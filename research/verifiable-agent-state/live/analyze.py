"""Paired project analysis of the migration ledgers, Python 3.10+.

python3 live/analyze.py --data OUT [--cache CACHE] [--with-examples]
Use --partial only for monitoring. Every inference, including a cached
duplicate prompt, contributes tokens to the logical workload. Actual elapsed
generation time is counted once per distinct prompt within each model.
"""
import argparse
import hashlib
import json
import math
import random
import re
from collections import Counter
from functools import lru_cache
from pathlib import Path
from statistics import fmean

ARMS = ("core", "scan", "cursor", "replay", "clean")
SIZES = ("1.5B", "0.5B")
FAULTS = (4, 9, 13)
SEED, RESAMPLES = 20261225, 20000
START = ("<|im_start|>system\nPython 3.10 migration. Replace each typing name by "
         "the equivalent lowercase builtin. Answer with one identifier only.<|im_end|>\n")
SPEC = Path(__file__).with_name("migration_specs.json")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def records(path, partial):
    if partial and not path.exists():
        return []
    raw = path.read_bytes()
    if partial and not raw.endswith(b"\n"):
        raw = raw[:raw.rfind(b"\n") + 1]
    return [json.loads(line) for line in raw.splitlines()]


def observation(site, root):
    # Only three lexical forms occur in the pinned sources. The coordinate
    # width uniquely identifies them. The key independently binds the bytes.
    kind = site["kind"]
    extra = site["end_column"] - site["column"] - len(kind)
    name = {0: "", 2: "t.", 7: "typing."}[extra] + kind
    if root:
        line = (root / site["path"]).read_bytes().decode().split("\n")[site["line"]-1]
        require(name == line[site["column"]-1:site["end_column"]-1], "source token mismatch")
    return name


def replay(run, project, calls, cache, verified):
    """Reconstruct the peer's choices, acknowledgments, effects and prompt keys."""
    arm, steps = run["arm"], run["steps"]
    label = f"{project['name']}/{arm}"
    sites = project["sites"]
    root = cache / "src" / project["name"] if cache else None
    require(type(run["success"]) is bool and len(sites) == 16 and 1 <= len(steps) <= 20, label)
    effects, errors, faults, examples = {}, [], {}, {}
    history, ack, until = "", 0, 0
    row = Counter()
    for j, (rank, key, outcome, reads, crash) in enumerate(steps):
        n = len(effects)
        require(all(type(i) is int for i in (rank, reads, crash)) and n < 16 and
                rank == (ack if arm == "cursor" else n), label + " controller rank")
        # With k=2 and singleton supports, a fresh core holds the next
        # three edits (or all remaining). A rejected edit retires nothing.
        read = n >= until if arm in ("core", "examples") else arm != "cursor"
        require(reads == int(read), label + " read")
        if read:
            until = n + 3
        site = sites[rank]
        prompt = observation(site, root)
        if errors:
            prompt = ("Incorrect: " + ",".join(errors) + ". Use the exact lowercase "
                      "spelling of the last name, without any module prefix: " + prompt)
        turn = "<|im_start|>user\n" + prompt + "<|im_end|>\n<|im_start|>assistant\n"
        prefix = history if arm == "replay" else ""
        if arm == "examples":
            prefix = "".join(examples.values())
        msg = START + prefix + turn
        require(hashlib.sha256(msg.encode()).hexdigest() == key and key in calls,
                label + f" missing or mismatched request at step {j+1}")
        rec = calls[key]
        exchange = turn + rec["answer"] + "<|im_end|>\n"
        history += exchange
        token = rec["answer"].strip().strip("`").strip()
        correct = token == site["kind"].lower()
        expect = "duplicate" if rank in effects else ("write" if correct else "reject")
        require(outcome == expect, label + " incorrect disposition")
        if outcome == "write":
            effects[rank] = token
            if not errors and len(examples) < 2:
                examples.setdefault(site["kind"], exchange)
        errors = errors + [token[:24]] if outcome == "reject" else []
        death = arm != "clean" and outcome == "write" and len(effects) in FAULTS
        require(crash == int(death), label + " invalid death sequence")
        if death:
            future = steps[j+1:]
            faults[len(effects)] = dict(reached=1, attempt=int(bool(future)),
                next_write=int(bool(future) and future[0][2] == "write"),
                later_write=int(any(x[2] == "write" for x in future)),
                eventual=int(run["success"]))
        else:
            ack = rank + int(outcome != "reject")
        row.update([outcome])
        row.update(calls=1, inp=rec["inp"], out=rec["out"], reads=reads, crashes=crash)
    require(len(steps) == 20 or len(effects) == 16, label + " prematurely stopped")
    # Success is the actual grader field. The runner raises (no completed
    # record) if a completed edit set fails its verifier. Optional regrading
    # checks identical applied patches just once across the paired runs.
    require(run["success"] == (len(effects) == 16), label + " inconsistent verifier status")
    if cache and len(effects) == 16:
        from verify_migration import verify_project
        identity = (project["name"], tuple(sorted(effects.items())))
        if identity not in verified:
            verified[identity] = verify_project(project, root, effects)
        require(verified[identity] == run["success"], label + " independent verifier disagrees")
    row.update(tokens=row["inp"]+row["out"], extra=row["reject"]+row["duplicate"],
               success=int(run["success"]))
    row["rate"] = 1000 * row["write"] / row["tokens"]
    return row, faults, tuple(s[1] for s in steps)


def metered(keys, calls):
    inp = sum(calls[k]["inp"] for k in keys)
    out = sum(calls[k]["out"] for k in keys)
    return dict(calls=len(keys), inp=inp, out=out, tokens=inp+out,
                seconds=round(sum(calls[k]["ns"] for k in keys)/1e9, 6))


@lru_cache(maxsize=3)
def draws(n):
    rng = random.Random(SEED)
    return [tuple(rng.randrange(n) for _ in range(n)) for _ in range(RESAMPLES)]


def paired(delta):
    """Percentile interval using the same resampled whole projects per contrast."""
    n = len(delta)
    if not n:
        return None
    if min(delta) == max(delta):
        return [round(delta[0], 7)] * 3
    boot = sorted(sum(delta[j] for j in sample)/n for sample in draws(n))
    def pct(p):
        i, r = divmod((RESAMPLES - 1) * p, 1000)
        return boot[i] + r/1000 * (boot[i+1] - boot[i])
    return [round(v, 7) for v in (fmean(delta), pct(25), pct(975))]


def effects(by_arm, ref="core"):
    comparisons = {}
    for arm in by_arm:
        if arm == ref:
            continue
        a, b = by_arm[ref], by_arm[arm]
        diffs = {key: [x[0][key]-y[0][key] for x,y in zip(a,b)]
                 for key in ("success", "rate", "write", "calls", "inp", "out", "tokens",
                             "reads", "duplicate", "reject")}
        wins, losses = diffs["success"].count(1), diffs["success"].count(-1)
        m = wins + losses
        p = min(1.0, 2*sum(math.comb(m, i) for i in range(min(wins, losses)+1))/(2**m))
        comparisons[arm] = dict(wins=wins, losses=losses, exact_p=p,
            equal_trajectories=sum(x[2] == y[2] for x,y in zip(a,b)),
            differences={k: paired(v) for k,v in diffs.items()})
    if ref == "examples":  # exploratory contrasts, separate from the primary family
        return comparisons
    running = 0
    for i, rec in enumerate(sorted(comparisons.values(), key=lambda x: x["exact_p"])):
        running = max(running, min(1., (len(comparisons)-i) * rec["exact_p"]))
        rec["holm_p"] = running
    return comparisons


def summary(parsed, calls, matched, names, ref):
    if not matched:
        return {"paired_projects": 0}
    by_arm = {a: [parsed[p,a] for p in matched] for a in names}
    arms = {}
    all_keys = set()
    for arm, items in by_arm.items():
        keys = {k for _,_,seq,_ in items for k in seq}
        all_keys.update(keys)
        totals = {k: sum(row[k] for row,_,_,_ in items) for k in
                  ("success", "write", "calls", "extra", "reject", "duplicate", "reads",
                   "crashes", "inp", "out", "tokens")}
        faults = {f: {k: sum(events.get(f, {}).get(k,0) for _,events,_,_ in items)
                      for k in ("reached", "attempt", "next_write", "later_write", "eventual")}
                  for f in FAULTS}
        totals["runs_with_new_keys"] = sum(bool(x[3]) for x in items)
        totals["runs_cached"] = len(items) - totals["runs_with_new_keys"]
        new = set().union(*(x[3] for x in items))
        faults["all"] = {k: sum(events[k] for events in faults.values()) for k in faults[4]}
        arms[arm] = dict(**totals, mean_rate=round(fmean(r["rate"] for r,_,_,_ in items),7),
             verified_by_call={t: sum(r["success"] for r,_,_,_ in items if r["calls"] <= t)
                               for t in range(16,21)},
             faults=faults, distinct=metered(keys, calls),
             first_use=metered(new, calls))
    logical = {k: sum(a[k] for a in arms.values()) for k in ("calls","inp","out","tokens")}
    return {"paired_projects": len(matched), "logical": logical,
            "paired_distinct": metered(all_keys, calls), "arms": arms,
            ref + "_minus": effects(by_arm, ref)}


def analyze(data, size, partial, cache, projects, verified, examples):
    runs = records(data / f"runs-{size}.jsonl", partial)
    extra = data / f"extra-{size}.jsonl"
    enabled = size == "0.5B" and examples
    # Secondary calls share the primary ledger. Always account for recorded
    # extra keys, without adding their projects to the primary paired tests.
    added = records(extra, partial) if size == "0.5B" and (enabled or extra.exists()) else []
    require(all(r["arm"] in ARMS for r in runs) and
            all(r["arm"] == "examples" for r in added), "unexpected arm or file")
    calls = {}
    for c in records(data / f"calls-{size}.jsonl", partial):
        key = c["key"]
        require(re.fullmatch("[a-f0-9]{64}", key) and key not in calls and
                isinstance(c["answer"], str) and all(type(c[k]) is int for k in ("inp","out","ns"))
                and c["ns"] > 0 and c["inp"] > 0 and 0 <= c["out"] <= 6, "invalid call")
        calls[key] = c
    parsed, seen = {}, set()
    for run in runs + added:
        name, arm = run["project"], run["arm"]
        require(name in projects and (name,arm) not in parsed, "invalid run key")
        vals = replay(run, projects[name], calls, cache, verified)
        parsed[name,arm] = (*vals, set(vals[2]) - seen)
        seen.update(vals[2])
    matched = [p for p in projects if all((p,a) in parsed for a in ARMS)]
    complete = len(matched) == 32 and len(seen) == len(calls) and (not enabled or len(added) == 32)
    require(partial or complete, f"{size}: incomplete replay or unreferenced calls")
    result = dict(complete=complete, runs=len(runs), extra_runs=len(added),
                  recorded_inference=metered(calls, calls), unreferenced_calls=len(calls)-len(seen))
    result.update(summary(parsed, calls, matched, ARMS, "core"))
    if enabled:
        result["exploratory"] = {}
        for label, names in (("all", list(projects)), ("last_16", list(projects)[16:])):
            subset = [p for p in names if p in matched and (p,"examples") in parsed]
            result["exploratory"][label] = summary(parsed, calls, subset,
                                                    ("examples","core","replay"), "examples")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--cache", type=Path, help="reread pinned source and rerun the Ruff verifier")
    parser.add_argument("--size", choices=SIZES)
    parser.add_argument("--partial", action="store_true", help="monitor complete pairs only")
    parser.add_argument("--with-examples", action="store_true", help="0.5B exploratory ablation")
    args = parser.parse_args()
    data = json.loads(SPEC.read_text())["projects"]
    projects = {p["name"]: p for p in data}
    require(len(projects) == len(data) == 32, "manifest project mismatch")
    verified = {}
    models = {s: analyze(args.data, s, args.partial, args.cache, projects, verified, args.with_examples)
              for s in ([args.size] if args.size else SIZES)}
    output = json.dumps(dict(unit="project", resamples=RESAMPLES, seed=SEED,
          interval="paired mean difference, 2.5%, 97.5% percentile bounds",
          testing="two-sided exact McNemar, Holm over 4 primary completion tests per model; exploratory p unadjusted",
          rate="mean of project-level accepted edits per 1000 logical tokens",
          time="unique prompt generation seconds; distinct overlaps arms; first_use disjoint by run order",
          verifier="logged and rechecked" if args.cache else "logged verify_project",
          distinct_rechecks=len(verified), models=models), indent=2)
    # Keep each numeric interval together for visual comparison.
    print(re.sub(r"\[\s+([0-9e+,\s.-]+)\s+\]",
                 lambda m: "[" + " ".join(m[1].split()) + "]", output))


if __name__ == "__main__":
    main()
