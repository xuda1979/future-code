"""Recorded usage and hypothetical retry sensitivity for the 441 public tapes.

From this directory, first populate a cache with replay_traces.py --cache PATH.
Then run python3 meter.py --cache PATH --emit-csv > meter.csv and
python3 meter.py --cache PATH > meter.json. Without --cache, totals use the
released numerical CSV only. The source pass reads JSON, never executes a
trace, and outputs only task identifiers and aggregate numbers.

One slot is one assistant message with a single recorded bash tool call.
The terminal submission is included. We sum extra.response.usage.total_tokens
directly. Residual = total - prompt - completion is left unclassified. We
neither add nor subtract cached prompt tokens. A missing cached field is
unknown. Reported cache sums are conditional on availability. CSV columns
retry_cached_* describe the original slots selected for repetition. They
do not project cache hits on a retry.

At each tenth nonterminal action the coordinator hypothetically dies after
commit before acknowledgment. Local reconciliation uses no additional model
call. Exact retry charges that recorded action's token counts once more,
holding everything else fixed. The latter is a sensitivity calculation,
not an observed retry, bill, cache prediction or newly graded solution.
Only an entire originally resolved tape fitting its own cap counts as retained.
"""
import argparse
from collections import Counter
import csv
import hashlib
import io
import json
import math
from pathlib import Path
import tarfile

HERE = Path(__file__).resolve().parent
REV = "2f6637a2557da1f7b5f2b583ab7090a077bbeed2"
INDEX = "40f164d5b8f1d249bf95a6df8b74b577fd8e519d"
LABEL_DIGEST = "2217bde53ceffe19cfdb937fabe9c30018b631c973d6af42bcc77049d4ef12ed"
MEMBER_DIGEST = "e09464aba60f0bcdb8bee30af5c19a3d06e4fa46180ec9e23148fba9e3677501"
CAPS = (250_000, 500_000, 1_000_000, 2_000_000, 4_000_000)
FIELDS = ("calls", "prompt", "completion", "residual", "total", "cached_calls", "cached_reported")
HEADERS = ["task", "resolved", *FIELDS, *("retry_" + k for k in FIELDS)]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(blob):
    return hashlib.sha256(blob).hexdigest()


def record(message):
    u = message["extra"]["response"]["usage"]
    p, c, t = (u[f + "_tokens"] for f in ("prompt", "completion", "total"))
    require(all(type(x) is int and x >= 0 for x in (p, c, t)), "missing or invalid usage")
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens")
    require(cached is None or type(cached) is int and 0 <= cached <= p, "invalid cache field")
    counts = {"calls": 1, "prompt": p, "completion": c, "total": t, "residual": t - p - c,
              "cached_calls": int(cached is not None)}
    if cached is not None:
        counts["cached_reported"] = cached
    return counts


def task_usage(payload, task, label):
    doc = json.loads(payload)
    require(doc["instance_id"] == task and doc["info"]["exit_status"] == "Submitted", task)
    messages = doc["messages"]
    seen, observed, retry = set(), Counter(), Counter()
    for i, message in enumerate(messages):
        if message["role"] != "assistant":
            continue
        action, = message["tool_calls"]
        key = action["id"]
        require(key and key not in seen and action["function"]["name"] == "bash", task)
        seen.add(key)
        terminal = i + 2 == len(messages)
        nxt = messages[i + 1]
        if terminal:
            require(nxt["role"] == "exit" and nxt["extra"]["exit_status"] == "Submitted", task)
        else:
            require(nxt["role"] == "tool" and nxt["tool_call_id"] == key, task)
        counts = record(message)
        observed.update(counts)
        if not terminal and len(seen) % 10 == 0:
            retry.update(counts)
    require(len(seen) == 1 + sum(m["role"] == "tool" for m in messages), task)
    row = {"task": task, "resolved": int(label["resolved"])}
    for prefix, values in (("", observed), ("retry_", retry)):
        for name in FIELDS:
            # A blank is different from an explicit zero in the source.
            row[prefix + name] = (None if name == "cached_reported" and not values["cached_calls"]
                                  else values[name])
    return row


def collect(cache):
    raw = (cache / "labels.json").read_bytes()
    require(digest(raw) == LABEL_DIGEST, "published labels changed")
    labels = json.loads(raw)
    records, manifest, reports = {}, {}, {}
    with tarfile.open(cache / "trajectories.tar.gz", mode="r|gz") as stream:
        for item in stream:
            if not item.isfile():
                continue
            name = item.name.split("/", 1)[-1]
            trace = name.startswith("trajs/") and name.endswith(".traj.json")
            report = name.startswith("logs/") and name.endswith("/report.json")
            if not (trace or report):
                continue
            require(name not in manifest and item.size <= 10_000_000, "unexpected member")
            blob = stream.extractfile(item).read()
            manifest[name] = digest(blob)
            if trace:
                task = name.removeprefix("trajs/").removesuffix(".traj.json")
                records[task] = task_usage(blob, task, labels[task])
            else:
                task = name.split("/")[1]
                verdict = json.loads(blob)[task]
                require(not verdict["infra_failure"], task)
                reports[task] = verdict["resolved"]
            del blob
    encoded = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    require(len(manifest) == 882 and digest(encoded) == MEMBER_DIGEST, "archive pin mismatch")
    require(set(records) == set(labels) == set(reports), "task sets differ")
    require(all(reports[t] == labels[t]["resolved"] for t in labels), "report mismatch")
    return [records[t] for t in sorted(records)]


def validate(rows):
    with (HERE / "tasks.csv").open() as f:
        baseline = {r["task"]: r for r in csv.DictReader(f)}
    require(len(rows) == len(baseline) == 441 and
            [r["task"] for r in rows] == sorted(baseline), "coverage mismatch")
    for r in rows:
        original = baseline[r["task"]]
        require(r["calls"] == int(original["actions"]) and
                r["retry_calls"] == (r["calls"] - 1) // 10 and
                r["resolved"] == int(original["resolved"]), "task mismatch")
        for prefix in ("", "retry_"):
            require(sum(r[prefix + k] for k in ("prompt", "completion", "residual")) ==
                    r[prefix + "total"], "usage components mismatch")
            n = r[prefix + "cached_calls"]
            require(0 <= n <= r[prefix + "calls"] and
                    (r[prefix + "cached_reported"] is None) == (n == 0), "cache coverage mismatch")


def csv_text(rows):
    fp = io.StringIO()
    writer = csv.DictWriter(fp, fieldnames=HEADERS, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return fp.getvalue()


def budget_area(rows):
    """Sweep half-open [observed, observed + retry) intervals for solved tapes.

    Equal endpoints are processed together. The peak is descriptive and uses
    a post-hoc cutoff, distinct from the fixed caps in the main table.
    """
    pairs = [(r["total"], r["retry_total"]) for r in rows if r["resolved"]]
    endpoints = Counter()
    for total, extra in pairs:
        require(total > 0 and extra >= 0, "invalid exposure interval")
        endpoints[total] += 1
        endpoints[total + extra] -= 1
    gap = peak = earliest = prior = area = 0
    pieces = []
    for cutoff, delta in sorted(endpoints.items()):
        if gap:
            area += gap * (cutoff - prior)
            pieces.append(gap * math.log1p((cutoff - prior) / prior))
        prior = cutoff
        gap += delta
        require(gap >= 0, "invalid cumulative difference")
        if gap > peak:
            peak, earliest = gap, cutoff
    direct = sum(extra for _, extra in pairs)
    logs = math.fsum(math.log1p(extra / total) for total, extra in pairs)
    require(gap == 0 and area == direct, "linear area mismatch")
    require(math.isclose(math.fsum(pieces), logs, rel_tol=1e-12), "log area mismatch")
    reconciled = sum(total <= earliest for total, _ in pairs)
    repeated = sum(total + extra <= earliest for total, extra in pairs)
    require(reconciled - repeated == peak, "peak retention mismatch")
    return {"resolved": len(pairs), "duplicate_exposure_tokens": direct,
            "sum_log1p_retry_ratio": round(logs, 12), "max_gap": peak,
            "smallest_maximizing_cap": earliest, "reconciled_at_peak": reconciled,
            "retry_at_peak": repeated}


def summary(rows):
    recorded = {k: sum(r[k] for r in rows if r[k] is not None) for k in FIELDS}
    retry = {"calls": sum(r["retry_calls"] for r in rows)}
    for k in ("prompt", "completion", "residual", "total"):
        retry[k] = sum(r["retry_" + k] for r in rows)
    require(recorded["calls"] == 19514 and retry["calls"] == 1711, "slot counts changed")
    resolved = sum(r["resolved"] for r in rows)
    caps = {}
    for limit in CAPS:
        fits = [r for r in rows if r["total"] <= limit]
        repeats = [r for r in rows if r["total"] + r["retry_total"] <= limit]
        caps[limit] = {"reconciled_complete": len(fits), "retry_complete": len(repeats),
                       "reconciled_retained": sum(r["resolved"] for r in fits),
                       "retry_retained": sum(r["resolved"] for r in repeats)}
    a = recorded["total"]
    b = a + retry["total"]
    return {"source": {"trajectory_revision": REV, "label_revision": INDEX,
                       "member_manifest_sha256": MEMBER_DIGEST, "labels_sha256": LABEL_DIGEST},
            "tasks": len(rows), "resolved": resolved, "recorded": recorded,
            "hypothetical_increment": retry,
            "uncapped": {"reconciled_total": a, "retry_total": b,
                         "reconciled_resolved_per_million": round(resolved * 1_000_000 / a, 9),
                         "retry_resolved_per_million": round(resolved * 1_000_000 / b, 9)},
            "resolved_budget_area": budget_area(rows), "task_caps": caps}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, help="existing replay_traces.py cache")
    parser.add_argument("--emit-csv", action="store_true")
    args = parser.parse_args()
    meter = HERE / "meter.csv"
    if args.cache:
        rows = collect(args.cache)
        if not args.emit_csv:
            require(csv_text(rows) == meter.read_text(), "usage CSV mismatch")
    else:
        with meter.open() as f:
            rows = [{k: (v if k == "task" else int(v) if v else None)
                     for k, v in r.items()} for r in csv.DictReader(f)]
    validate(rows)
    if args.emit_csv:
        print(csv_text(rows), end="")
    else:
        print(json.dumps(summary(rows), indent=2))


if __name__ == "__main__":
    main()
