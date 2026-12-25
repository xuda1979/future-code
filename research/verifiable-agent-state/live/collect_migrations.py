"""Rebuild the pinned 32-project Python migration sample.

python3 collect_migrations.py --cache /tmp/migration
Ruff 0.11.13 must be available (see verify_migration.py). Reads pinned PyPI
source archives, never installs, executes or imports their contents. SHA-256
digests in the manifest were obtained from each PyPI release's JSON endpoint.
The frozen project list is a convenience sample. Its license labels reproduce
PyPI classifier names, with multiple labels joined by OR for display. Consult
the original distribution for its actual terms. Paths omit the archive root.
Rows and Unicode columns are 1-based, with end_column exclusive. The selected
original modules and the archives remain in the cache, outside this repo.
"""
import argparse
from collections import defaultdict, deque
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
from urllib.request import urlopen

from verify_migration import KINDS, RUFF_VERSION, _check_python, _lint, ruff_binary, verify_project

SPEC = Path(__file__).with_name("migration_specs.json")


def archive(project, cache):
    folder = cache / "sdists"
    folder.mkdir(exist_ok=True, parents=True)
    filename = project["filename"]
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+\.tar\.gz", filename):
        raise ValueError("invalid source archive filename")
    path = folder / filename
    if path.is_file():
        data = path.read_bytes()
    else:
        url = project["url"]
        if not url.startswith("https://files.pythonhosted.org/packages/"):
            raise ValueError("expected an official PyPI download")
        with urlopen(url, timeout=60) as response:
            data = response.read(2_000_001)
    if hashlib.sha256(data).hexdigest() != project["sha256"]:
        raise ValueError("archive digest mismatch: " + filename)
    if not path.exists():
        path.write_bytes(data)
    return data


def sources(project, data):
    # Strip the sdist root directory. Exclude tests, docs and all non-module
    # members. Never use extractall, follow symlinks or import project code.
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for entry in tar:
            parts = PurePosixPath(entry.name).parts
            if (not entry.isfile() or len(parts) < 3 or not entry.name.endswith(".py")
                    or entry.size > 500_000 or ".." in parts or "/" in parts
                    or "\\" in entry.name):
                continue
            package = parts[2:] if parts[1] == "src" else parts[1:]
            if package[0] != project["module"] or "tests" in package or "test" in package:
                continue
            blob = tar.extractfile(entry).read()
            if b"typing" not in blob or not re.search(rb"\b(?:List|Tuple|Set|Dict|FrozenSet|Type)\b", blob):
                continue
            key = "/".join(parts[1:])
            if key in files:
                raise ValueError("duplicate module " + key)
            files[key] = blob
    return files


def discover(files, exe, limit=16):
    # Lexical path order, then source order. Eligible fixes must be marked
    # safe by Ruff and replace exactly one token or qualified type name.
    buckets = defaultdict(deque)
    for path, blob in sorted(files.items()):
        try:
            text = blob.decode("utf8")
            _check_python(text, path)
        except (SyntaxError, ValueError, UnicodeError):
            continue
        lines = text.split("\n")
        diagnostics = sorted(_lint(exe, text),
                             key=lambda x: (x["location"]["row"], x["location"]["column"]))
        for diag in diagnostics:
            fix = diag.get("fix") or {}
            if fix.get("applicability") != "safe" or len(fix["edits"]) != 1:
                continue
            patch = fix["edits"][0]
            a, b = patch["location"], patch["end_location"]
            if a != diag["location"] or b != diag["end_location"] or a["row"] != b["row"]:
                continue
            token = lines[a["row"]-1][a["column"]-1:b["column"]-1]
            kind = token.split(".")[-1]
            if (kind not in KINDS or patch["content"] != kind.lower()
                    or not re.fullmatch(r"(?:[A-Za-z_]\w*\.)?[A-Za-z]+", token)):
                continue
            buckets[kind].append({"path": path, "line": a["row"], "column": a["column"],
                                  "end_column": b["column"], "kind": kind})
    # Interleave kinds deterministically. No two actions edit the same line.
    selected, used = [], set()
    while any(buckets.values()):
        for kind in sorted(buckets):
            q = buckets[kind]
            while q:
                site = q.popleft()
                key = site["path"], site["line"]
                if key not in used:
                    selected.append(site)
                    used.add(key)
                    break
            if len(selected) == limit:
                return selected
    return selected


def rebuild(project, cache, exe):
    files = sources(project, archive(project, cache))
    sites = discover(files, exe)
    if len(sites) != 16 or len({s["kind"] for s in sites}) < 2:
        raise ValueError(f"{project['name']}: insufficient variety at {len(sites)} sites")
    root = cache / "src" / project["name"]
    hashes = {}
    for path in sorted({s["path"] for s in sites}):
        hashes[path] = hashlib.sha256(files[path]).hexdigest()
        out = root / path
        out.parent.mkdir(parents=True, exist_ok=True)
        if out.exists() and out.read_bytes() != files[path]:
            raise ValueError("existing source differs: " + path)
        out.write_bytes(files[path])
    result = dict(project, files=hashes, sites=sites)
    verify_project(result, root, {i: s["kind"].lower() for i, s in enumerate(sites)})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    args = parser.parse_args()
    cache = args.cache.resolve()
    exe = ruff_binary(cache)
    data = json.loads(SPEC.read_text())
    if data["ruff"] != RUFF_VERSION or data["rule"] != "UP006" or data["target"] != "py310":
        raise ValueError("unexpected task definition")
    seen = set()
    for project in data["projects"]:
        if project["name"] in seen or not re.fullmatch("[a-z0-9-]+", project["name"]):
            raise ValueError("invalid or repeated package")
        seen.add(project["name"])
        if rebuild(project, cache, exe) != project:
            raise ValueError("site or source mismatch: " + project["name"])
    print(f"Verified {len(seen)} projects and {len(seen)*16} edits")


if __name__ == "__main__":
    main()
