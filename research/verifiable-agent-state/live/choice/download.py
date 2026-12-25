"""Rebuild an execution-labelled binary choice subset, never executing patch code.

Python 3.12, pyarrow 25.0.1, requests. Run with an output directory outside
the checkout. Cache and issues.jsonl contain third-party material. Keep them
local. Only instance_id, repo, problem_statement, a and b are model inputs.
This is a conditional choice test, not a SWE-bench resolution score.
"""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest, sha256
from itertools import combinations
from pathlib import Path
import argparse
import json
import random
import re
import threading

import pyarrow.parquet as parquet
import requests
from requests.adapters import HTTPAdapter

PINS = json.loads(Path(__file__).with_name("pins.json").read_text())
LOCAL = threading.local()
EXCLUDE = re.compile(r"(^|/)(tests?(/|_)|repro|debug|example|temp|check|verify|demo|scripts?)")


def fetch(path, url, digest=None):
    if not path.exists():
        if not hasattr(LOCAL, "session"):
            LOCAL.session = requests.Session()
            LOCAL.session.mount("https://", HTTPAdapter(max_retries=3))
        temp = path.with_suffix(".partial")
        with LOCAL.session.get(url, stream=True, timeout=60) as resp:
            resp.raise_for_status()
            with temp.open("wb") as out:
                for buf in resp.iter_content(131072):
                    out.write(buf)
        temp.replace(path)
    if digest:
        with path.open("rb") as f:
            if file_digest(f, "sha256").hexdigest() != digest:
                raise ValueError(f"Content changed at {url}")
    return path


def base(m):
    return PINS["artifacts"].format(run=PINS["runs"][m]["name"])


def shortlist(cache):
    parq = fetch(cache / "data.parquet", PINS["issues"], PINS["issues_sha256"])
    items = parquet.ParquetFile(parq).read(
        columns=["instance_id", "repo", "problem_statement"], use_threads=False).to_pylist()
    candidates = {item["instance_id"]: [] for item in items}
    for m, run in enumerate(PINS["runs"]):
        labels = json.loads(fetch(cache / f"{m}_labels", PINS["labels"].format(
            run=run["name"]), run["labels_sha256"]).read_bytes())
        path = fetch(cache / f"{m}_preds", base(m) + "/all_preds.jsonl", run["preds_sha256"])
        seen = set()
        with path.open("rb") as preds:
            for line in preds:
                record = json.loads(line)
                key, patch = record["instance_id"], record["model_patch"] or ""
                if key in seen or key not in labels or key not in candidates:
                    continue
                seen.add(key)
                files = re.findall("^diff --git a/(.*?) b/", patch, re.M)
                if (files and "@@" in patch and len(patch) <= 15000 and
                        all(f.endswith(".py") and not EXCLUDE.search(f) for f in files)):
                    candidates[key].append((m, patch, labels[key]["resolved"]))
    ranked = []
    for item in items:
        key = item["instance_id"]
        pairs = [(a, b) for a, b in combinations(candidates[key], 2)
                 if a[2] != b[2] and a[1] != b[1]]
        if pairs:
            # Stable tie-break by run order in the manifest.
            a, b = min(pairs, key=lambda p: (max(len(p[0][1]), len(p[1][1])),
                                             len(p[0][1]) + len(p[1][1])))
            size = len(a[1]) + len(b[1]) + len(item["problem_statement"])
            ranked.append((size, key, a, b, item))
    print(f"{len(ranked)} eligible issues")
    return sorted(ranked)[:PINS["count"]]


def audit(job):
    cache, key, (m, patch, resolved) = job
    url = base(m) + f"/logs/{key}/"
    diff = fetch(cache / "patches" / f"{m}_{key}.diff", url + "patch.diff").read_bytes()
    report = fetch(cache / "reports" / f"{m}_{key}.json", url + "report.json").read_bytes()
    row = json.loads(report)[key]
    failed = any(row["tests_status"][s]["failure"] for s in ("FAIL_TO_PASS", "PASS_TO_PASS"))
    if (diff != patch.encode() or row["patch_successfully_applied"] is not True or
            row["resolved"] is not resolved or resolved == failed):
        raise ValueError(f"Patch or grading mismatch for {m}, {key}")
    return sha256(report).digest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    root = args.output
    for name in ("reports", "patches"):
        (root / name).mkdir(parents=True, exist_ok=True)
    rows = shortlist(root)
    jobs = [(root, key, p) for _, key, a, b, _ in rows for p in (a, b)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        digest = sha256(b"".join(pool.map(audit, jobs))).hexdigest()
    if digest != PINS["ordered_report_hashes_sha256"]:
        raise ValueError("Execution report digest mismatch")
    rng = random.Random(PINS["seed"])
    lines, sources = [], {}
    for index, (_, key, a, b, item) in enumerate(rows):
        if index % 32 == 0:
            block = list("ab" * 16)
            rng.shuffle(block)
        winner = block[index % 32]
        if a[2] != (winner == "a"):
            a, b = b, a
        lines.append(json.dumps(dict(**item, a=a[1], b=b[1], winner=winner), ensure_ascii=False))
        sources[key] = {letter: PINS["runs"][entry[0]]["name"]
                        for letter, entry in (("a", a), ("b", b))}
    data = ("\n".join(lines) + "\n").encode()
    if sha256(data).hexdigest() != PINS["output_sha256"]:
        raise ValueError("Output digest mismatch")
    (root / "issues.jsonl").write_bytes(data)
    (root / "sources.json").write_text(json.dumps(sources, indent=2))
    print(f"{len(rows)} verified pairs, SHA-256 {PINS['output_sha256']}")


if __name__ == "__main__":
    main()
