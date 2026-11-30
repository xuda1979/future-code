#!/usr/bin/env python3
"""Trusted multi-host execution endpoint for Future-Code Swarm.

One JSON request on stdin -> one JSON reply on stdout. The operator fixes
--repo/--root/--config in the pinned adapter command (for example behind SSH).
Remote workers are disposable execution accelerators; they never certify PASS.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from typing import Any

MAX_REQUEST = 64 * 1024 * 1024


def encoded(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def read_json(path: Path) -> Any:
    return json.loads(path.read_text())


def atomic(path: Path, value: Any) -> None:
    data = encoded(value)
    temp = path.with_name(path.name + f".{os.getpid()}.tmp")
    with open(temp, "xb") as out:
        os.chmod(temp, 0o600)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.replace(temp, path)


def safe_rel(path: str) -> Path:
    if not isinstance(path, str) or not path or path.startswith("/") or "\x00" in path or "\\" in path or ":" in path:
        raise ValueError("unsafe path")
    parts = path.split("/")
    if any(not p or p in (".", "..", ".git", ".future-code") for p in parts):
        raise ValueError("unsafe path")
    return Path(*parts)


def in_scope(path: str, scopes: list[str]) -> bool:
    return any(path == scope or path.startswith(scope + "/") for scope in scopes)


def run(argv: list[str], cwd: Path, timeout_ms: int, max_bytes: int, stdin: bytes | None = None,
        env_allow: list[str] | None = None) -> dict[str, Any]:
    if not argv or not isinstance(argv[0], str) or not Path(argv[0]).is_absolute():
        raise ValueError("worker command must use absolute executable")
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(cwd),
        "TMPDIR": str(cwd),
        "TMP": str(cwd),
        "TEMP": str(cwd),
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
    }
    for name in env_allow or []:
        if name in os.environ:
            env[name] = os.environ[name]
    proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
    try:
        out, err = proc.communicate(stdin, timeout=max(0.001, timeout_ms / 1000))
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out, err = proc.communicate()
        return {"code": -1, "stdout": out[-max_bytes:].decode("utf-8", "replace"),
                "stderr": (err[-max_bytes:] + b"\nworker command deadline exceeded")[-max_bytes:].decode("utf-8", "replace")}
    total = len(out) + len(err)
    if total > max_bytes:
        return {"code": proc.returncode, "stdout": out[-max_bytes // 2:].decode("utf-8", "replace"),
                "stderr": (err[-max_bytes // 2:] + b"\nworker output exceeded byte budget")[-max_bytes:].decode("utf-8", "replace"), "truncated": True}
    return {"code": proc.returncode, "stdout": out.decode("utf-8", "replace"), "stderr": err.decode("utf-8", "replace")}


GIT = shutil.which("git")
if not GIT:
    raise RuntimeError("git executable not found")


def git(repo: Path, args: list[str], timeout_ms: int = 30000, stdin: bytes | None = None) -> str:
    result = run([GIT, "--no-pager", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                  "-c", "core.autocrlf=false", *args], repo, timeout_ms, 16 * 1024 * 1024, stdin)
    if result["code"] != 0 or result.get("truncated"):
        raise ValueError(f"git {args[0]} failed: {result['stderr'][-1200:]}")
    return result["stdout"]


def scoped_inventory(tree: Path, scopes: list[str], prefix: str | None = None) -> list[str]:
    if prefix is None:
        paths = scopes
    elif in_scope(prefix, scopes):
        paths = [prefix]
    else:
        paths = [scope for scope in scopes if in_scope(scope, [prefix])]
    if not paths:
        return []
    return git(tree, ["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                      "--", *dict.fromkeys(paths)]).split("\0")


def load_template(path: Path) -> dict[str, Any]:
    cfg = read_json(path)
    if not isinstance(cfg, dict) or set(cfg) - {"checks"}:
        raise ValueError("invalid worker template")
    checks = cfg.get("checks", {})
    if not isinstance(checks, dict):
        raise ValueError("invalid worker checks")
    for name, spec in checks.items():
        if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", name) or not isinstance(spec, dict):
            raise ValueError("invalid worker check")
        if set(spec) - {"argv", "envAllow"}:
            raise ValueError("invalid worker check")
        argv = spec.get("argv")
        if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x and "\x00" not in x for x in argv):
            raise ValueError("invalid worker check argv")
        if not Path(argv[0]).is_absolute():
            raise ValueError("worker check executable must be absolute")
        env = spec.get("envAllow", [])
        if not isinstance(env, list) or not all(isinstance(x, str) and re.fullmatch(r"[A-Z_][A-Z0-9_]*", x) for x in env):
            raise ValueError("invalid worker check envAllow")
        if any(x.startswith(("LD_", "DYLD_", "NODE_OPTIONS", "PYTHONPATH")) for x in env):
            raise ValueError("unsafe worker check envAllow")
    return cfg


def state_dir(root: Path, workspace: str) -> Path:
    if not re.fullmatch(r"[a-f0-9]{64}", workspace):
        raise ValueError("invalid workspace")
    return root / workspace


def check_no_symlinks(tree: Path, rel: Path) -> None:
    current = tree
    for part in rel.parts:
        current = current / part
        if current.exists() and current.is_symlink():
            raise ValueError("symlink access forbidden")


NAMESPACE_FLAGS = ["--user", "--map-root-user", "--mount", "--pid", "--fork",
                   "--kill-child", "--propagation", "private", "--mount-proc", "--"]


def writer_capability(repo: Path) -> dict[str, str]:
    launcher = shutil.which("unshare")
    if sys.platform != "linux" or not launcher:
        raise ValueError("remote contained writer capability unavailable")
    launcher = str(Path(launcher).resolve())
    live = run([launcher, *NAMESPACE_FLAGS, "/bin/sh", "-c", 'test "$$" -eq 1'],
               repo, 4000, 4096)
    if live["code"] != 0:
        raise ValueError("remote writer namespace capability unavailable")
    return {"launcher": launcher, "sha256": hashlib.sha256(Path(launcher).read_bytes()).hexdigest()}


def workspace_capabilities(prepared: dict[str, Any]) -> dict[str, Any]:
    return {"workspaceBatch": 1, "sourceScopes": 1, **({"writerClosure": 1} if prepared.get("writer") else {})}


def prepare(root: Path, repo: Path, request: dict[str, Any]) -> dict[str, Any]:
    workspace = request.get("workspace")
    directory = state_dir(root, workspace)
    tree = directory / "tree"
    material = {k: request.get(k) for k in (
        "baseCommit", "dependencyPatches", "restorePatch", "task", "protectedPaths", "allowedChecks", "allowedProbes", "limits"
    )}
    if request.get("requireWriterClosure") is True:
        material["requireWriterClosure"] = True
    binding = hashlib.sha256(encoded(material)).hexdigest()
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(root / "registry.lock", "a+b") as registry:
        fcntl.flock(registry, fcntl.LOCK_EX)
        state_path = directory / "state.json"
        if state_path.exists():
            state = read_json(state_path)
            if state.get("binding") != binding:
                raise ValueError("workspace binding drift")
            if tree.exists():
                return {"ok": True, "result": {"workspace": workspace, "reused": True,
                                               "capabilities": workspace_capabilities(state["request"])}}
        if tree.exists():
            shutil.rmtree(tree)
        writer = writer_capability(repo) if request.get("requireWriterClosure") is True else None
        git(repo, ["cat-file", "-e", f"{request['baseCommit']}^{{commit}}"])
        git(repo, ["worktree", "add", "--detach", str(tree), request["baseCommit"]])
        try:
            for patch in request.get("dependencyPatches", []):
                if not isinstance(patch, str):
                    raise ValueError("invalid dependency patch")
                if patch:
                    git(tree, ["apply", "--index", "--whitespace=nowarn", "-"], stdin=patch.encode())
            # The worker's own patch must exclude already-verified dependency
            # changes. Pin their composed tree before applying the task's
            # resumable patch.
            base_tree = git(tree, ["write-tree"]).strip()
            restore = request.get("restorePatch")
            if restore:
                if not isinstance(restore, str):
                    raise ValueError("invalid restore patch")
                git(tree, ["apply", "--index", "--whitespace=nowarn", "-"], stdin=restore.encode())
            prepared = {
                "baseCommit": request["baseCommit"],
                "baseTree": base_tree,
                "task": request["task"],
                "protectedPaths": request.get("protectedPaths", []),
                "allowedChecks": request.get("allowedChecks", []),
                "allowedProbes": request.get("allowedProbes", {}),
                "limits": request["limits"],
                **({"writer": writer} if writer else {}),
            }
            atomic(state_path, {"binding": binding, "request": prepared, "created": time.time()})
        except Exception:
            try:
                git(repo, ["worktree", "remove", "--force", str(tree)])
            except Exception:
                pass
            shutil.rmtree(directory, ignore_errors=True)
            raise
    return {"ok": True, "result": {"workspace": workspace, "reused": False,
                                   "capabilities": workspace_capabilities(prepared)}}


def context(root: Path, workspace: str) -> tuple[Path, dict[str, Any]]:
    directory = state_dir(root, workspace)
    state = read_json(directory / "state.json")
    tree = directory / "tree"
    if not tree.exists():
        raise ValueError("workspace missing")
    return tree, state["request"]


def source_context(lines: list[str], index: int, radius: int, excerpt: str, max_bytes: int) -> dict[str, Any]:
    """Same bounded, contiguous context contract as the local search backend."""
    desired_start, desired_end = max(0, index - radius), min(len(lines), index + radius + 1)
    start, end, size = index, index + 1, len(lines[index].encode())
    if size > max_bytes:
        return {"startLine": start + 1, "endLine": end,
                "content": excerpt.encode()[:max_bytes].decode("utf-8", errors="ignore"), "truncated": True}
    before = after = True
    for distance in range(1, radius + 1):
        left, right = index - distance, index + distance
        if before and left >= desired_start:
            count = len(lines[left].encode()) + 1
            if size + count <= max_bytes:
                start, size = left, size + count
            else:
                before = False
        if after and right < desired_end:
            count = len(lines[right].encode()) + 1
            if size + count <= max_bytes:
                end, size = right + 1, size + count
            else:
                after = False
    return {"startLine": start + 1, "endLine": end, "content": "\n".join(lines[start:end]),
            "truncated": start > desired_start or end < desired_end}


def search_source(tree: Path, prepared: dict[str, Any], args: dict[str, Any],
                  scopes: list[str]) -> dict[str, Any]:
    """Read-only literal discovery; cursors assume an unchanged private tree."""
    if set(args) - {"query", "additionalQueries", "path", "limit", "cursor", "contextLines"}:
        raise ValueError("unexpected search argument")
    query, prefix, limit, cursor = args.get("query"), args.get("path"), args.get("limit", 20), args.get("cursor")
    context_lines = args.get("contextLines", 0)

    def search_path(path: str) -> Path:
        rel = safe_rel(path)
        if any(ord(c) < 32 for c in path):
            raise ValueError("unsafe search path")
        return rel

    additional = args.get("additionalQueries", [])
    if not isinstance(additional, list) or len(additional) > 7 or ("additionalQueries" in args and not additional):
        raise ValueError("invalid additionalQueries (1..7 literals)")
    queries = [query, *additional]
    for term in queries:
        if not isinstance(term, str) or not term or len(term.encode()) > 256 or any(c in term for c in ("\x00", "\r", "\n")):
            raise ValueError("invalid search query (single-line literal, 1..256 UTF-8 bytes)")
    if len(set(queries)) != len(queries):
        raise ValueError("duplicate search query")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("invalid search limit")
    if type(context_lines) is not int or not 0 <= context_lines <= 20:
        raise ValueError("invalid search contextLines")
    if prefix is not None:
        search_path(prefix)
        if not in_scope(prefix, scopes) and not any(in_scope(scope, [prefix]) for scope in scopes):
            raise ValueError("search path outside task authority")
    if cursor is not None:
        if not isinstance(cursor, dict) or set(cursor) != {"path", "line"}:
            raise ValueError("invalid search cursor")
        search_path(cursor["path"])
        if not in_scope(cursor["path"], scopes) or (prefix is not None and not in_scope(cursor["path"], [prefix])):
            raise ValueError("search cursor outside task authority")
        if type(cursor["line"]) is not int or not 1 <= cursor["line"] <= 9007199254740991:
            raise ValueError("invalid search cursor line")
    max_out = prepared["limits"]["maxToolOutputBytes"]
    max_file = min(max_out, 1024 * 1024)
    max_read = min(8 * 1024 * 1024, max_file * 64)
    deadline = time.monotonic() + prepared["limits"]["toolTimeoutMs"] / 1000
    result: dict[str, Any] = {"matches": [], "nextCursor": None, "scannedFiles": 0, "skippedFiles": 0, "bytesRead": 0}

    def finish(next_cursor: dict[str, Any] | None) -> dict[str, Any]:
        result["nextCursor"] = next_cursor
        if len(encoded(result)) > max_out:
            raise ValueError("search response exceeds output budget")
        return result

    names = scoped_inventory(tree, scopes, prefix)
    files = sorted({p for p in names if p and in_scope(p, scopes) and (prefix is None or in_scope(p, [prefix]))})
    for path in files:
        if cursor and path < cursor["path"]:
            continue
        start = cursor["line"] if cursor and cursor["path"] == path else 1
        if result["scannedFiles"] >= 256 or result["bytesRead"] + max_file + 1 > max_read or time.monotonic() >= deadline:
            return finish({"path": path, "line": start})
        result["scannedFiles"] += 1
        try:
            rel = search_path(path)
            check_no_symlinks(tree, rel)
            target = tree / rel
            fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_size > max_file:
                    raise ValueError("search file too large or not regular")
                data = bytearray()
                while len(data) <= max_file:
                    chunk = os.read(fd, min(16384, max_file + 1 - len(data)))
                    data.extend(chunk)
                    if not chunk or b"\x00" in chunk:
                        break
            finally:
                os.close(fd)
            result["bytesRead"] += len(data)
            if len(data) > max_file:
                raise ValueError("search file exceeds byte budget")
            if b"\x00" in data:
                raise ValueError("binary search input")
            text = data.decode("utf-8")
        except (OSError, ValueError):
            result["skippedFiles"] += 1
            continue
        if not any(term in text for term in queries):
            continue
        lines = text.split("\n")
        for i in range(start, len(lines) + 1):
            if time.monotonic() >= deadline:
                return finish({"path": path, "line": i})
            line = lines[i - 1]
            hits = [(pos, j) for j, term in enumerate(queries) if (pos := line.find(term)) >= 0]
            if not hits:
                continue
            at, first = min(hits)
            end = at + len(queries[first])
            excerpt = line[max(0, at - 40):end + 80]
            match = {"path": path, "line": i, "text": excerpt, "truncated": excerpt != line}
            if additional:
                match["matchedQueryIndices"] = [j for _, j in hits]
            if context_lines:
                match["context"] = source_context(lines, i - 1, context_lines, excerpt, max(0, min(8192, max_out // 2 - 512)))
            result["matches"].append(match)
            if len(result["matches"]) > limit or len(encoded({**result, "nextCursor": {"path": path, "line": i}})) + 64 > max_out:
                result["matches"].pop()
                if not result["matches"]:
                    raise ValueError("search output budget cannot fit one match; narrow the path or increase the configured output budget")
                return finish({"path": path, "line": i})
    return finish(None)


def tool(root: Path, template: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
    tree, prepared = context(root, request["workspace"])
    call = request.get("call")
    if not isinstance(call, dict) or not isinstance(call.get("name"), str) or not isinstance(call.get("arguments"), dict):
        raise ValueError("invalid tool call")
    name = call["name"]
    args = call["arguments"]
    task = prepared["task"]
    write_scope = task.get("writeScope", [])
    read_scope = [*write_scope, *task.get("readScope", [])]
    if "sourceScopes" in request:
        scopes = request["sourceScopes"]
        if name not in ("read_file", "list_files", "search_files") or not isinstance(scopes, list) or len(scopes) > 32:
            raise ValueError("invalid active source scopes")
        for scope in scopes:
            safe_rel(scope)
            if not in_scope(scope, read_scope):
                raise ValueError("source scope outside task authority")
        read_scope = scopes
    protected = prepared.get("protectedPaths", [])
    limits = prepared["limits"]
    max_out = limits["maxToolOutputBytes"]
    timeout = limits["toolTimeoutMs"]

    if name == "search_files":
        return {"ok": True, "result": search_source(tree, prepared, args, read_scope)}

    if name == "list_files":
        offset = args.get("offset", 0)
        limit = args.get("limit", 100)
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 200:
            raise ValueError("invalid listing range")
        names = scoped_inventory(tree, read_scope)
        files = sorted({p for p in names if p and in_scope(p, read_scope)})
        return {"ok": True, "result": {"files": files[offset:offset + limit], "total": len(files)}}

    if name in ("read_file", "write_file", "edit_file", "delete_file"):
        path = args.get("path")
        rel = safe_rel(path)
        scopes = write_scope if name != "read_file" else read_scope
        if not in_scope(path, scopes):
            raise ValueError("path outside task scope")
        if name != "read_file" and any(in_scope(path, [p]) or in_scope(p, [path]) for p in protected):
            raise ValueError("protected path")
        check_no_symlinks(tree, rel)
        target = tree / rel
        if name == "read_file":
            start = args.get("start", 1)
            count = args.get("lines", 100)
            if type(start) is not int or start <= 0 or type(count) is not int or not 1 <= count <= 300:
                raise ValueError("invalid line range")
            if not target.is_file() or target.stat().st_size > max_out:
                raise ValueError("file too large or not regular")
            data = target.read_bytes()
            if b"\x00" in data:
                raise ValueError("binary file unsupported")
            text = data.decode("utf-8")
            lines = text.split("\n")
            return {"ok": True, "result": {"path": path, "start": start, "totalLines": len(lines),
                                             "content": "\n".join(lines[start - 1:start - 1 + count])}}
        if name == "delete_file":
            if not target.is_file():
                raise ValueError("not a regular file")
            target.unlink()
            return {"ok": True, "result": {"path": path, "deleted": True}}
        if name == "write_file":
            content = args.get("content")
            if not isinstance(content, str):
                raise ValueError("content must be text")
        else:
            old = args.get("oldText")
            new = args.get("newText")
            if not isinstance(old, str) or not old or not isinstance(new, str):
                raise ValueError("invalid literal edit")
            content = target.read_text()
            if content.count(old) != 1:
                raise ValueError("edit requires exactly one match")
            content = content.replace(old, new, 1)
        if "\x00" in content or len(content.encode()) > max_out:
            raise ValueError("file exceeds text budget")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        git(tree, ["add", "-f", "--", path])
        return {"ok": True, "result": {"path": path, "bytes": len(content.encode()), "changed": True}}

    if name in ("run_check", "run_probe"):
        check_name = args.get("name")
        probes = prepared.get("allowedProbes", {})
        if name == "run_probe":
            probe_timeout = probes.get(check_name)
            if (not isinstance(probe_timeout, int) or isinstance(probe_timeout, bool)
                    or not 0 < probe_timeout <= 2000):
                raise ValueError("probe not permitted or deadline invalid")
            timeout = min(timeout, probe_timeout)
        elif check_name not in prepared.get("allowedChecks", []):
            raise ValueError("check not permitted")
        spec = template.get("checks", {}).get(check_name)
        if not spec:
            raise ValueError("worker check not configured")
        writer = prepared.get("writer")
        argv = spec["argv"]
        if writer:
            launcher = Path(writer["launcher"])
            if hashlib.sha256(launcher.read_bytes()).hexdigest() != writer["sha256"]:
                raise ValueError("remote writer launcher changed")
            argv = [str(launcher), *NAMESPACE_FLAGS, *argv]
        result = run(argv, tree, timeout, max_out, env_allow=spec.get("envAllow", []))
        if writer and (result["code"] < 0 or result["stderr"].startswith("unshare:")):
            state_path = state_dir(root, request["workspace"]) / "state.json"
            state = read_json(state_path)
            state["quarantined"] = True
            atomic(state_path, state)
            raise ValueError("remote writer closure uncertain")
        return {"ok": True, "result": result}

    raise ValueError("unknown remote tool")


def snapshot(root: Path, request: dict[str, Any]) -> dict[str, Any]:
    tree, prepared = context(root, request["workspace"])
    max_patch = prepared["limits"]["maxPatchBytes"]
    git(tree, ["add", "-A", "--", "."])
    base_tree = prepared["baseTree"]
    names = git(tree, ["diff", "--cached", "--no-renames", "--name-only", "-z", base_tree]).split("\0")
    for name in filter(None, names):
        safe_rel(name)
        if not in_scope(name, prepared["task"].get("writeScope", [])):
            raise ValueError(f"patch scope violation: {name}")
        if any(in_scope(name, [p]) or in_scope(p, [name]) for p in prepared.get("protectedPaths", [])):
            raise ValueError("protected patch path")
        check_no_symlinks(tree, safe_rel(name))
    patch = git(tree, ["diff", "--cached", "--no-ext-diff", "--no-renames", "--binary", base_tree])
    if len(patch.encode()) > max_patch:
        raise ValueError("patch exceeds budget")
    return {"ok": True, "patch": patch}


def certify(root: Path, request: dict[str, Any]) -> dict[str, Any]:
    workspace = request["workspace"]
    state_path = state_dir(root, workspace) / "state.json"
    state = read_json(state_path)
    if not state["request"].get("writer") or state.get("quarantined"):
        raise ValueError("remote workspace lacks certified writer closure")
    tree, _ = context(root, workspace)
    result = snapshot(root, request)
    identity = {"workspace": workspace, "tree": git(tree, ["write-tree"]).strip(),
                "patch": hashlib.sha256(result["patch"].encode()).hexdigest(), "backend": "pid_namespace"}
    if state.get("seal") is not None and state["seal"] != identity:
        raise ValueError("sealed remote worktree changed")
    state["seal"] = identity
    atomic(state_path, state)
    return {**result, "result": identity}


def batch(root: Path, template: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
    calls = request.get("calls")
    kind = request.get("kind")
    allowed = {"read_file", "list_files", "search_files"} if kind == "read" else {"write_file", "edit_file", "delete_file"}
    # Validate the entire finite operation class before producing any effect.
    # Checks and jobs have distinct replay semantics and can never join a batch.
    if kind not in ("read", "workspace-write") or not isinstance(calls, list) or not 1 <= len(calls) <= 32:
        raise ValueError("invalid workspace batch")
    for call in calls:
        if not isinstance(call, dict) or call.get("name") not in allowed or not isinstance(call.get("arguments"), dict):
            raise ValueError("invalid workspace batch call")
        if not isinstance(call.get("id"), str) or not call["id"]:
            raise ValueError("invalid workspace batch call identity")
    if len({call["id"] for call in calls}) != len(calls):
        raise ValueError("duplicate workspace batch call identity")

    source_scopes = request.get("sourceScopes")
    if source_scopes is not None and (kind != "read" or not isinstance(source_scopes, list) or len(source_scopes) != len(calls)):
        raise ValueError("invalid workspace batch source scopes")

    def execute(item: tuple[int, dict[str, Any]]) -> dict[str, Any]:
        index, call = item
        try:
            scoped = {"workspace": request["workspace"], "call": call}
            if source_scopes is not None and source_scopes[index] is not None:
                scoped["sourceScopes"] = source_scopes[index]
            reply = tool(root, template, scoped)
            result = reply.get("result") if reply["ok"] else {"error": reply.get("error", "remote tool failed")}
        except Exception as exc:
            result = {"error": str(exc)[:2048]}
        return {"callId": call["id"], "result": result}

    if kind == "read":
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(4, len(calls))) as pool:
            results = list(pool.map(execute, enumerate(calls)))
        return {"ok": True, "result": {"results": results}}
    results = [execute(item) for item in enumerate(calls)]
    # No write result escapes without its exact scoped snapshot. A lost reply
    # leaves a disposable tree; the host rebuilds and replays the entire group.
    reply = snapshot(root, request)
    reply["result"] = {"results": results}
    return reply


def dispose(root: Path, repo: Path, workspace: str) -> dict[str, Any]:
    directory = state_dir(root, workspace)
    tree = directory / "tree"
    with open(root / "registry.lock", "a+b") as registry:
        fcntl.flock(registry, fcntl.LOCK_EX)
        if tree.exists():
            try:
                git(repo, ["worktree", "remove", "--force", str(tree)])
            except Exception:
                return {"ok": False, "error": "remote worktree cleanup failed; preserved for inspection"}
        shutil.rmtree(directory, ignore_errors=True)
    return {"ok": True, "result": {"disposed": True}}


def endpoint(root: Path, repo: Path, template: dict[str, Any], request: Any) -> dict[str, Any]:
    if not isinstance(request, dict) or request.get("schema") != 1:
        raise ValueError("invalid request")
    op = request.get("op")
    workspace = request.get("workspace")
    state_dir(root, workspace)
    # Keep this lock outside the removable directory. Mutations, preparation
    # and cleanup exclude concurrent RPCs; read parallelism stays inside batch.
    with open(root / f"{workspace}.lock", "a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if op == "prepare":
            return prepare(root, repo, request)
        if op in ("tool", "batch", "snapshot", "certify"):
            state = read_json(state_dir(root, workspace) / "state.json")
            if state.get("quarantined"):
                raise ValueError("remote worktree is quarantined")
            if state.get("seal") and op != "certify":
                raise ValueError("remote writer effects are closed")
        if op == "certify":
            return certify(root, request)
        if op == "tool":
            return tool(root, template, request)
        if op == "batch":
            return batch(root, template, request)
        if op == "snapshot":
            return snapshot(root, request)
        if op == "dispose":
            return dispose(root, repo, workspace)
        raise ValueError("unknown operation")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--repo", required=True, type=Path)
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    repo = args.repo.resolve()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not (repo / ".git").exists():
        raise ValueError("worker repo must be a Git repository")
    raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
    if len(raw) > MAX_REQUEST:
        raise ValueError("request too large")
    request = json.loads(raw)
    template = load_template(args.config.resolve())
    try:
        reply = endpoint(root, repo, template, request)
    except Exception as exc:
        reply = {"ok": False, "error": str(exc)[:2048]}
    sys.stdout.buffer.write(encoded(reply) + b"\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
        print(f"worker endpoint failure: {str(exc)[:512]}", file=sys.stderr)
        raise SystemExit(64)
