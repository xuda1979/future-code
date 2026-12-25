"""Replay real first-parent path changes as a read-only review query.

Default: python3 gitpaths.py > gitresults.json (offline).
Verify the data with --from-git in a full checkout or --from-github with
the GitHub CLI. Both regenerate the input on stdout for a bytewise comparison.

The sample ends at BASE, inclusive. Every commit, including an empty one or
merge, is a time step. The change is relative to its first parent. Collect
filename and previous_filename (when present), so both sides of a rename
count. gitpaths.json stores the oldest parent hash, then [commit hash, path
IDs] pairs in oldest-to-newest first-parent order. For each commit scan the
unique changed paths in lexical order. Assign the next integer starting at 0
on first occurrence. Store the sorted IDs. All paths in this sample are ASCII.

An anchor is the gap between the catalog and the future edits. Rows describe
prior changes for review, not evidence that their patches still apply. No
pre-anchor edits remove rows. Every subsequent changed path, including those
from commits too wide for the catalog, is disabled for the rest of the window.
Anchors overlap. Counts are descriptive, not independent trials.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess

from state import Row, check, cheap, compact, decode, first

BASE = "c5b103a3c4badcedfbd6157d16ca205503313aa7"
N = 100
D = 3
TRACE = Path(__file__).with_name("gitpaths.json")


def command(*args):
    return subprocess.check_output(args)


def regenerated(from_git):
    """No collection in default mode. Optional collection only reads public history."""
    records = []
    sha = BASE
    for _ in range(N):
        if not re.fullmatch("[0-9a-f]{40}", sha):
            raise ValueError("bad commit ID")
        if from_git:
            parent = command("git", "rev-parse", "--verify", sha + "^1").decode().strip()
            # A rename becomes a delete + add with the same union of paths.
            raw = command("git", "diff", "--no-renames", "--no-ext-diff",
                          "--name-only", "-z", parent, sha, "--")
            names = {x.decode("ascii") for x in raw.split(b"\0") if x}
        else:
            endpoint = f"repos/xuda1979/future-code/commits/{sha}?per_page=100"
            data = json.loads(command("gh", "api", "--hostname", "github.com", endpoint))
            files = data["files"]
            if (data["sha"] != sha or len(files) >= 100 or
                    sum(f["changes"] for f in files) != data["stats"]["total"]):
                raise ValueError("unexpected or potentially paginated GitHub response")
            parent = data["parents"][0]["sha"]
            names = {f["filename"] for f in files}
            names.update(f["previous_filename"] for f in files if f.get("previous_filename"))
        records.append((sha, names))
        sha = parent
    ids = {}
    changes = []
    for commit, names in reversed(records):
        atoms = sorted(ids.setdefault(p, len(ids)) for p in sorted(names))
        changes.append([commit, atoms])
    return {"parent": sha, "changes": changes}


def checked_changes(data):
    commits = data["changes"]
    assert len(commits) == N and commits[-1][0] == BASE
    hashes = [data["parent"]] + [c for c, _ in commits]
    assert len(set(hashes)) == N + 1
    assert all(re.fullmatch("[0-9a-f]{40}", s) for s in hashes)
    seen = set()
    result = []
    for _, atoms in commits:
        assert all(type(x) is int and x >= 0 for x in atoms)
        assert atoms == sorted(set(atoms))
        seen.update(atoms)
        assert seen == set(range(len(seen)))
        result.append(frozenset(atoms))
    return tuple(result)


def measure(changes, lookback, horizon, k):
    counts = Counter()
    for a in range(lookback, len(changes) - horizon + 1):
        # Rank uses twice the age, leaving gaps. The nearest preceding
        # change has age one. Keep duplicate rows in the full reference.
        rows = tuple(Row(2 * age, changes[a - age]) for age in range(1, lookback + 1)
                     if 1 <= len(changes[a - age]) <= D)
        core = compact(rows, k)
        active_paths = frozenset().union(*(row.support for row in core))
        counts.update(anchors=1, rows=len(rows), retained=len(core))
        failed = frozenset()
        for edit in changes[a:a + horizon]:
            failed = failed | edit
            proof = decode(core, failed, k, D)
            assert check(core, failed, k, D, proof)
            full, candidate = first(rows, failed), first(core, failed)
            # Independent scan over chronological indices, without Row objects.
            idx = next((i for i in range(a-1, a-lookback-1, -1)
                        if 1 <= len(changes[i]) <= D and not changes[i] & failed), None)
            assert (None if full is None else a - full.rank // 2) == idx
            simple, exact = cheap(core, failed, k), proof["exact"]
            # A stronger count-only test ignores edits absent from the core.
            mapped = len(failed & active_paths) <= k
            assert (len(failed) <= k) <= mapped <= simple <= exact <= (full == candidate)
            counts.update(queries=1, budget=len(failed) <= k, core_budget=mapped,
                          cheap=simple, exact=exact,
                          full_nonnull=full is not None, certified_nonnull=exact and full is not None,
                          blind_errors=candidate != full,
                          wrong_nonnull=candidate is not None and candidate != full,
                          top_errors=first(rows[:len(core)], failed) != full)
    assert counts["queries"] == (N - lookback - horizon + 1) * horizon
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    opts = parser.add_mutually_exclusive_group()
    opts.add_argument("--from-git", action="store_true")
    opts.add_argument("--from-github", action="store_true")
    args = parser.parse_args()
    if args.from_git or args.from_github:
        data = regenerated(args.from_git)
        checked_changes(data)
        print(json.dumps(data, separators=(",", ":")))
        return
    raw = TRACE.read_bytes()
    changes = checked_changes(json.loads(raw))
    summary = dict(base=BASE, sha256=hashlib.sha256(raw).hexdigest(),
                   commits=len(changes), unique_paths=len(set().union(*changes)),
                   path_touches=sum(map(len, changes)),
                   empty=sum(not c for c in changes), wide=sum(len(c) > D for c in changes))
    windows = {}
    for lookback, horizon in ((30, 20), (20, 10), (20, 20), (30, 10)):
        windows[f"{lookback}/{horizon}"] = {
            k: measure(changes, lookback, horizon, k) for k in (1, 2, 3)}
    print(json.dumps(dict(summary=summary, windows=windows), indent=2))


if __name__ == "__main__":
    main()
