#!/usr/bin/env python3
"""Report new or worsened tracked layout findings against a pinned Git policy."""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import date
import hashlib
import json
import posixpath
import re
import subprocess

POLICY_PATH = "config/layout.json"
SOURCE_EXTENSIONS = (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts")
IMPORT = re.compile(rb"""(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.[^'"\r\n]+)['"]""")


def git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


def tree_files(tree: str) -> dict[str, tuple[str, int]]:
    result = {}
    for entry in git("ls-tree", "-rlz", tree).split(b"\0"):
        if not entry:
            continue
        meta, name = entry.split(b"\t", 1)
        mode, kind, oid, size = meta.split()
        if kind == b"blob":
            result[name.decode()] = (oid.decode(), int(size))
    return result


def resolve_import(source: str, text: str, files: dict) -> str | None:
    path = posixpath.normpath(posixpath.join(posixpath.dirname(source), text))
    if path in files:
        return path
    stem, suffix = posixpath.splitext(path)
    paths = [path + ext for ext in SOURCE_EXTENSIONS] + [path + "/index" + ext for ext in SOURCE_EXTENSIONS]
    if suffix in (".js", ".mjs", ".cjs"):
        paths.extend(stem + ext for ext in (".ts", ".tsx", ".mts", ".cts"))
    resolved = [candidate for candidate in paths if candidate in files]
    return resolved[0] if len(resolved) == 1 else None


def blob_edges(files: dict, policies: list[dict], cache: dict) -> dict[tuple[str, str, str], int]:
    reports = {}
    for source, (oid, size) in files.items():
        if not source.endswith(SOURCE_EXTENSIONS) or size > 1_048_576:
            continue
        rules = [rule for rule in policies if source.startswith(rule["from"])]
        if not rules:
            continue
        if oid not in cache:
            code = git("cat-file", "blob", oid)
            cache[oid] = [match.decode() for match in IMPORT.findall(code)]
        for target in cache[oid]:
            resolved = resolve_import(source, target, files)
            if resolved and any(resolved.startswith(rule["to"]) and not rule["allow"] for rule in rules):
                reports[source, "resolved_layer_import", resolved] = 1
    return reports


def findings(files: dict, policy: dict, cache: dict, policy_date: date) -> dict[tuple[str, str, str], int]:
    rules = sorted(policy["directoryRules"], key=lambda rule: len(rule["prefix"]), reverse=True)
    exceptions = {(ex["path"], ex["rule"]) for ex in policy["exceptions"]
                  if not ex.get("expiry") or date.fromisoformat(ex["expiry"]) >= policy_date}
    allowed_root = set(policy["rootAllowlist"])
    results = {}
    for path, (_, size) in files.items():
        if "/" not in path:
            if path not in allowed_root and (path, "root_path") not in exceptions:
                results[path, "root_path", ""] = max(1, size)
            continue
        rule = next(rule for rule in rules if path.startswith(rule["prefix"]))
        suffix = ".tar.gz" if path.endswith(".tar.gz") else posixpath.splitext(path)[1]
        if "*" not in rule["extensions"] and suffix not in rule["extensions"] and (path, "extension") not in exceptions:
            results[path, "extension", suffix] = max(1, size)
        if size > rule["maxBytes"] and (path, "blob_size") not in exceptions:
            results[path, "blob_size", ""] = size - rule["maxBytes"]
    results.update(blob_edges(files, policy["allowedImports"], cache))
    return results


def compare(base_ref: str, candidate_ref: str, policy_ref: str) -> dict:
    def commit(ref: str) -> str:
        return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()
    policy_commit = commit(policy_ref)
    raw = git("show", policy_commit + ":" + POLICY_PATH)
    policy = json.loads(raw)
    if policy.get("schemaVersion") != 1 or sum(rule["prefix"] == "" for rule in policy["directoryRules"]) != 1:
        raise ValueError("Expected a supported tracked layout policy with one fallback")
    policy_date = date.fromisoformat(git("show", "-s", "--format=%cs", policy_commit).decode().strip())
    base_tree = git("rev-parse", commit(base_ref) + "^{tree}").decode().strip()
    candidate_tree = git("rev-parse", commit(candidate_ref) + "^{tree}").decode().strip()
    cache: dict[str, list[str]] = {}
    baseline = findings(tree_files(base_tree), policy, cache, policy_date)
    candidate = findings(tree_files(candidate_tree), policy, cache, policy_date)
    regressions = [{"path": key[0], "rule": key[1], "target": key[2] or None,
                    "prior": baseline.get(key, 0), "current": severity}
                   for key, severity in sorted(candidate.items()) if severity > baseline.get(key, 0)]
    return {"mode": "report_only", "base_tree": base_tree, "candidate_tree": candidate_tree,
            "policy_commit": policy_commit, "policy_sha256": hashlib.sha256(raw).hexdigest(),
            "baseline_findings": dict(Counter(key[1] for key in baseline)),
            "candidate_findings": dict(Counter(key[1] for key in candidate)), "regressions": regressions}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--candidate", default="HEAD")
    parser.add_argument("--policy-revision", default="HEAD")
    args = parser.parse_args()
    print(json.dumps(compare(args.base, args.candidate, args.policy_revision), indent=2))
