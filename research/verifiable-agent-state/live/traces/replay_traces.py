"""Descriptive replay of a frozen, ordered tape. Never executes downloaded code.

Default: reconstruct results offline from numerical task rows. With --cache,
download and cross-check the original archive and labels before replaying.
See README.md for the read units, protocol and limits of the counterfactual.
"""
import argparse
from collections import Counter
import csv
import hashlib
import io
import json
from pathlib import Path
from statistics import median
import sys
import tarfile
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
from state import Row, audit, build_proofs, check, decode, first  # noqa: E402

RUN = "20260901_mini-v2.4.2_gemini-3-5-flash"
REF = "2f6637a2557da1f7b5f2b583ab7090a077bbeed2"
INDEX = "40f164d5b8f1d249bf95a6df8b74b577fd8e519d"
ARCHIVE = f"https://codeload.github.com/SWE-bench/{RUN}/tar.gz/{REF}"
LABELS = (f"https://raw.githubusercontent.com/SWE-bench/experiments/{INDEX}/"
          f"evaluation/verified/{RUN}/per_instance_details.json")
LABELS_SHA256 = "2217bde53ceffe19cfdb937fabe9c30018b631c973d6af42bcc77049d4ef12ed"
MEMBERS_SHA256 = "e09464aba60f0bcdb8bee30af5c19a3d06e4fa46180ec9e23148fba9e3677501"
COLUMNS = ["task", "resolved", "api_calls", "actions", "observations", "nonzero",
           "command_bytes", "observation_bytes", "retry_command_bytes"]
BUDGETS = (20, 40, 50, 60, 80, 100)
PERIOD = 10


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def cached(url, path, limit):
    if not path.exists():
        size = 0
        tmp = path.with_suffix(".part")
        try:
            with urlopen(url, timeout=120) as src, tmp.open("wb") as dst:
                while chunk := src.read(1 << 18):
                    size += len(chunk)
                    require(size <= limit, "download exceeds pin size guard")
                    dst.write(chunk)
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
    require(path.stat().st_size <= limit, "file too large")
    return path


def tape(payload, task, label):
    doc = json.loads(payload)
    messages = doc["messages"]
    require(doc["instance_id"] == task and doc["info"]["mini_version"] == "2.4.2", task)
    require(doc["info"]["exit_status"] == "Submitted" and messages[-1]["role"] == "exit", task)
    seen = set()
    commands = 0
    outputs = 0
    nonzero = 0
    retries = 0
    observed = 0
    for i, message in enumerate(messages):
        if message["role"] != "assistant":
            continue
        call, = message["tool_calls"]
        require(call["id"] and call["id"] not in seen, "unmatched tool call")
        seen.add(call["id"])
        function = call["function"]
        require(function["name"] == "bash", "unexpected tool")
        command = json.loads(function["arguments"])["command"]
        require(command.strip(), "empty tool command")
        nbytes = len(command.encode("utf8"))
        commands += nbytes
        reply = messages[i + 1]
        if i == len(messages) - 2:
            require(reply["role"] == "exit" and reply["extra"]["exit_status"] == "Submitted", task)
        else:
            require(reply["role"] == "tool" and reply["tool_call_id"] == call["id"], task)
            require(isinstance(reply["content"], str) and reply["content"], "missing observation")
            observed += 1
            outputs += len(reply["content"].encode("utf8"))
            nonzero += int(reply["extra"].get("returncode") != 0)
            if observed % PERIOD == 0:
                retries += nbytes
    require(observed == len(seen) - 1 == sum(m["role"] == "tool" for m in messages), task)
    return {"task": task, "resolved": int(label["resolved"]), "api_calls": label["api_calls"],
            "actions": len(seen), "observations": observed, "nonzero": nonzero,
            "command_bytes": commands, "observation_bytes": outputs,
            "retry_command_bytes": retries}


def collect(cache):
    cache.mkdir(parents=True, exist_ok=True)
    data = cached(LABELS, cache / "labels.json", 1_000_000).read_bytes()
    require(hashlib.sha256(data).hexdigest() == LABELS_SHA256, "label digest mismatch")
    labels = json.loads(data)
    archive = cached(ARCHIVE, cache / "trajectories.tar.gz", 100_000_000)
    manifest, rows, reports = {}, {}, {}
    # Read individual JSON members without extracting a working tree. Hash
    # decompressed members so gzip timestamps and compression changes do not matter.
    with tarfile.open(archive, "r|gz") as tar:
        for entry in tar:
            if not entry.isfile():
                continue
            name = entry.name.split("/", 1)[-1]
            traj = name.startswith("trajs/") and name.endswith(".traj.json")
            report = name.startswith("logs/") and name.endswith("/report.json")
            if not (traj or report):
                continue
            require(name not in manifest and entry.size <= 10_000_000, "unexpected archive member")
            payload = tar.extractfile(entry).read()
            manifest[name] = hashlib.sha256(payload).hexdigest()
            if traj:
                task = name[6:-10]
                rows[task] = tape(payload, task, labels[task])
            else:
                task = name.split("/")[1]
                result = json.loads(payload)[task]
                require(not result["infra_failure"], task)
                reports[task] = result["resolved"]
            del payload
    require(len(labels) == 441 and set(labels) == set(reports) == set(rows), "coverage mismatch")
    require(all(reports[t] == labels[t]["resolved"] for t in labels), "disagreeing outcomes")
    encoded = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    digest = hashlib.sha256(encoded).hexdigest()
    require(digest == MEMBERS_SHA256, "member manifest digest mismatch: " + digest)
    return [rows[t] for t in sorted(rows)]


def serialize(rows):
    stream = io.StringIO()
    writer = csv.DictWriter(stream, fieldnames=COLUMNS, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return stream.getvalue()


def checkpoint_reads(n):
    """One distinct singleton per command. Certificates are checked, not assumed."""
    rows = tuple(Row(i, frozenset([i])) for i in range(1, n + 1))
    reads = 0
    curve = [0]
    checkpoint = None
    for step in range(1, n + 1):
        completed = frozenset(range(1, step))
        target = first(rows, completed)
        # Start every selection from the persisted checkpoint. This also
        # exercises every possible single loss of transient state before ACK.
        if checkpoint is not None:
            kept, previous = json.loads(checkpoint)
            core = tuple(Row(i, frozenset([i])) for i in kept)
            anchor = frozenset(previous)
            cert = decode(core, completed - anchor, 2, 1)
            require(check(core, completed - anchor, 2, 1, cert), "proof rejected")
        if checkpoint is None or not cert["exact"]:
            live = tuple(r for r in rows if r.support.isdisjoint(completed))
            core = audit(live, 2, 1, build_proofs(live, 2, 1))
            checkpoint = json.dumps([[row.rank for row in core], sorted(completed)])
            reads += 1
            rank = core[0].rank
        else:
            rank = cert["candidate"]
        # The simple committed-prefix baseline needs only a scalar, and
        # makes no catalog read. It works only for consecutive retirements.
        host_index = len(completed) + 1
        require(rank == target.rank == step == host_index, "resume at wrong slot")
        curve.append(reads)
    require(reads == (n + 2) // 3, "unexpected checkpoint cadence")
    return curve


def timeline(n):
    """0 denotes a duplicate rejected by the host and acknowledged on retry."""
    result = []
    durable = 0
    ack = 0
    while durable < n:
        proposed = ack + 1
        if proposed == durable:
            result.append(0)
            ack = durable
        else:
            require(proposed == durable + 1, "cursor drift")
            durable += 1
            result.append(durable)
            if durable == n or durable % PERIOD:
                ack = durable
    require(result.count(0) == (n - 1) // PERIOD, "duplicate count")
    return result


def evaluate(rows):
    total = Counter()
    repos = Counter()
    budgets = {b: Counter() for b in BUDGETS}
    single = Counter()
    for row in rows:
        n, ok = row["actions"], row["resolved"]
        require(n > 1 and n - 1 == row["observations"] and ok in (0, 1), "bad task data")
        repos[row["task"].rsplit("-", 1)[0]] += 1
        curve, cursor = checkpoint_reads(n), timeline(n)
        total.update(tasks=1, resolved=ok, action_slots=n, tool_observations=n-1,
                     nonzero=row["nonzero"], actions_vs_api_mismatches=int(n != row["api_calls"]),
                     full_reads=n, checkpoint_reads=curve[-1], cursor_duplicates=len(cursor)-n,
                     command_bytes=row["command_bytes"], observation_bytes=row["observation_bytes"],
                     retry_command_bytes=row["retry_command_bytes"])
        # Every nonterminal position separately, no double counting of success:
        # these are fault positions, not new tasks. The receipt-indexed next
        # ordinal works independently of the lost local acknowledgement.
        for fault in range(1, n):
            ack = fault - 1
            single.update(positions=1, cursor_duplicate=int(ack + 1 == fault),
                          checkpoint_load_next=curve[fault + 1] - curve[fault],
                          cursor_retained_at_50=ok * int(n + 1 <= 50),
                          receipt_retained_at_50=ok * int(n <= 50))
        for b, counts in budgets.items():
            # A terminal submission is an attempt. No unfinished prefix gets a
            # pass label, even if its intermediate patch may have been enough.
            steps = min(n, b)
            attempted = cursor[:b]
            duplicates = attempted.count(0)
            progress = len(attempted) - duplicates
            # Position j needs j original proposals and floor((j-1)/P)
            # duplicate acknowledgements before it, including near cutoff.
            expected = sum(j + (j-1) // PERIOD <= b for j in range(1, n+1))
            require(progress == expected, "inconsistent cursor prefix")
            counts.update(full_reads=steps, checkpoint_reads=curve[steps],
                          receipt_committed=steps, cursor_committed=progress,
                          cursor_attempts=len(attempted), cursor_duplicates=duplicates,
                          receipt_completed=int(steps == n), cursor_completed=int(progress == n),
                          receipt_retained=ok * int(steps == n), cursor_retained=ok * int(progress == n))
    lengths = sorted(x["actions"] for x in rows)
    return {"full": total, "actions": {"min": min(lengths), "median": median(lengths),
                                      "max": max(lengths)},
            "repos": dict(sorted(repos.items())), "single_fault": single, "budgets": budgets}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, help="check against original public records")
    parser.add_argument("--emit-csv", action="store_true", help="write numerical rows instead of results")
    args = parser.parse_args()
    path = HERE / "tasks.csv"
    if args.cache:
        rows = collect(args.cache)
        if not args.emit_csv:
            require(serialize(rows) == path.read_text(), "released CSV mismatch")
    else:
        with path.open() as src:
            rows = [{k: (v if k == "task" else int(v)) for k, v in r.items()}
                    for r in csv.DictReader(src)]
    require(len(rows) == len({r["task"] for r in rows}) == 441, "incomplete public sample")
    if args.emit_csv:
        sys.stdout.write(serialize(rows))
    else:
        print(json.dumps(evaluate(rows), indent=2))


if __name__ == "__main__":
    main()
