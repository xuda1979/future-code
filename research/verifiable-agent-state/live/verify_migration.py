"""Independent checks for a 16-site Python 3.10 UP006 migration.

No project imports, tests or setup scripts. Compilation creates an in-memory
code object, never executed. This checks targeted syntactic modernization,
not runtime compatibility, annotation consumers or the absence of other lint.
Use Ruff 0.11.13 on PATH, set RUFF, or install in <cache>/tools/bin.
"""
import ast
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

RUFF_VERSION = "0.11.13"
KINDS = ("Dict", "FrozenSet", "List", "Set", "Tuple", "Type")


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def ruff_binary(cache):
    local = Path(cache) / "tools" / "bin" / "ruff"
    exe = os.environ.get("RUFF") or (str(local) if local.is_file() else shutil.which("ruff"))
    if not exe:
        raise RuntimeError("Ruff 0.11.13 required")
    version = subprocess.check_output([exe, "--version"], text=True).strip()
    _require(version == "ruff " + RUFF_VERSION, "unexpected Ruff version " + version)
    return exe


def _lint(exe, source):
    # The stdin name is invariant and no local config is consulted.
    result = subprocess.run([exe, "check", "--no-cache", "--isolated",
                             "--target-version", "py310", "--select", "UP006",
                             "--no-fix", "--output-format", "json",
                             "--stdin-filename", "module.py", "-"],
                            input=source.encode("utf-8"), capture_output=True, timeout=30)
    _require(result.returncode in (0, 1), "Ruff invocation failed: " + result.stderr.decode())
    issues = json.loads(result.stdout)
    _require(all(x["code"] == "UP006" for x in issues), "unexpected parse/lint failure")
    return issues


def _check_python(text, path):
    tree = ast.parse(text, filename=path, mode="exec", feature_version=(3, 10))
    compile(tree, path, "exec", dont_inherit=True)


def verify_project(project, root, edits, count=16):
    """Validate all edits (zero-based site index -> builtin); return True or raise.

    root is the pristine source directory <cache>/src/<project>. All patches
    are materialized in memory. One edit per line preserves the coordinates
    of all subsequent sites. A residual UP006 elsewhere need not be fixed.
    """
    root = Path(root).resolve()
    sites = project["sites"]
    _require(len(sites) == count and set(edits) == set(range(len(sites)))
             and all(type(k) is int for k in edits), "expected all indexed edits")
    by_file = defaultdict(list)
    for i, site in enumerate(sites):
        by_file[site["path"]].append((site, edits[i]))
    _require(set(by_file) == set(project["files"]), "source manifest mismatch")
    exe = ruff_binary(root.parent.parent)
    for filename, replacements in by_file.items():
        path = (root / filename).resolve()
        _require(path.is_relative_to(root), "path escapes project")
        raw = path.read_bytes()
        _require(hashlib.sha256(raw).hexdigest() == project["files"][filename],
                 f"pristine source changed: {filename}")
        before = raw.decode("utf-8")
        _check_python(before, filename)
        initial = _lint(exe, before)
        by_location = {(x["location"]["row"], x["location"]["column"]): x for x in initial}
        lines = before.split("\n")
        modified = set()
        expected = Counter(x["location"]["row"] for x in initial)
        for site, replacement in replacements:
            line, col, end = site["line"], site["column"], site["end_column"]
            loc = f"{filename}:{line}:{col}"
            _require(line not in modified and 1 <= line <= len(lines), f"bad site at {loc}")
            modified.add(line)
            code = lines[line - 1]
            _require(1 <= col < end <= len(code) + 1, f"bad columns at {loc}")
            token = code[col-1:end-1]
            kind = token.split(".")[-1]
            _require(kind in KINDS and kind == site["kind"] and
                     re.fullmatch(r"(?:[A-Za-z_]\w*\.)?[A-Za-z]+", token),
                     f"source token mismatch at {loc}")
            _require(type(replacement) is str and replacement == kind.lower(),
                     f"wrong builtin at {loc}")
            issue = by_location.get((line, col))
            _require(issue is not None and (issue.get("fix") or {}).get("applicability") == "safe",
                     f"missing safe diagnostic at {loc}")
            patch = [{"content": replacement, "location": {"row": line, "column": col},
                      "end_location": {"row": line, "column": end}}]
            _require(issue["fix"]["edits"] == patch, f"Ruff disagrees at {loc}")
            lines[line-1] = code[:col-1] + replacement + code[end-1:]
            expected[line] -= 1
        after = "\n".join(lines)
        _check_python(after, filename)
        residual = Counter(x["location"]["row"] for x in _lint(exe, after))
        _require(residual == expected, f"unexpected residual diagnostics in {filename}")
    return True
