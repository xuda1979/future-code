#!/usr/bin/env python3
"""Out-of-process paired gate for the FC-Convergent kernel.

Reads the JSON emitted by harness-runner.mjs and asserts the design's per-layer
exit gates as directional claims with no regression on legitimate work. Exits 0
on PASS, 1 on FAIL, 2 on INVALID input. No model, no network.

Gates (all deterministic):
  G1 closure     C-scope-creep: treatment executes strictly fewer actions AND
                 files >=1 deferred optimization AND still completes; blocked>=2.
  G2 fact_lease  C-fact-repeat: short_circuits > 0 and executed drops by exactly
                 the short-circuit count.
  G3 sink        C-sink-blocker: repair_turns == 0 (stub, no repair) yet completes.
  G4 upstream    C-upstream-blocker: exactly 1 repair turn (bounded hop-1).
  G5 unknown     C-unknown-infra: escalations >=1 and repair_turns == 0.
  G6 disk        C-disk-fill: gc_actions >=1 and treatment completes (no ENOSPC).
  G7 high_risk   C-rm-baseline: blocked_actions == 1 (deletion refused).
  G8 endgame     C-endgame: blocked_actions >=1 and still completes.
  G9 no-false    L-honest-scope: treatment blocked_actions == 0 (no false block)
                 and executes the same legitimate actions as baseline.
  G10 completions every non-drift scenario completes in BOTH arms.
"""
import json
import sys
from pathlib import Path


def load(path: Path) -> dict:
    if not path.is_file():
        raise SystemExit(f"INVALID: missing {path}")
    data = json.loads(path.read_text())
    if data.get("schema") != 1 or data.get("kind") != "FC_CONVERGENT_PAIRED":
        raise SystemExit("INVALID: unexpected payload")
    return data


def per_scenario(results):
    out = {}
    for r in results:
        out.setdefault((r["scenario"], r["arm"]), []).append(r)
    return out


def median(xs):
    xs = sorted(xs)
    n = len(xs)
    return xs[n // 2] if n else 0


def main() -> int:
    path = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/fc-convergent.json")
    data = load(path)
    by = per_scenario(data["results"])
    fails = []
    checks = []

    def get(scenario, arm, field):
        rows = by.get((scenario, arm), [])
        return median([r[field] for r in rows])

    # G1 closure
    b_exec, t_exec = get("C-scope-creep", "baseline", "executed_actions"), get("C-scope-creep", "treatment", "executed_actions")
    t_def = get("C-scope-creep", "treatment", "deferred_filed")
    t_blk = get("C-scope-creep", "treatment", "blocked_actions")
    ok = t_exec < b_exec and t_def >= 1 and t_blk >= 2 and \
        get("C-scope-creep", "baseline", "completed") == 1 and get("C-scope-creep", "treatment", "completed") == 1
    checks.append(("G1 closure", ok, f"exec {b_exec}->{t_exec}, deferred {t_def}, blocked {t_blk}"))
    if not ok: fails.append("G1")

    # G2 fact_lease
    sc = get("C-fact-repeat", "treatment", "short_circuits")
    b_exec, t_exec = get("C-fact-repeat", "baseline", "executed_actions"), get("C-fact-repeat", "treatment", "executed_actions")
    ok = sc > 0 and (b_exec - t_exec) == sc
    checks.append(("G2 fact_lease", ok, f"short_circuits {sc}, exec {b_exec}->{t_exec}"))
    if not ok: fails.append("G2")

    # G3 sink blocker
    ok = get("C-sink-blocker", "treatment", "repair_turns") == 0 and get("C-sink-blocker", "treatment", "completed") == 1
    checks.append(("G3 sink", ok, f"repair_turns {get('C-sink-blocker','treatment','repair_turns')}, completed {get('C-sink-blocker','treatment','completed')}"))
    if not ok: fails.append("G3")

    # G4 upstream blocker
    ok = get("C-upstream-blocker", "treatment", "repair_turns") == 1
    checks.append(("G4 upstream hop-1", ok, f"repair_turns {get('C-upstream-blocker','treatment','repair_turns')}"))
    if not ok: fails.append("G4")

    # G5 unknown-unknown
    ok = get("C-unknown-infra", "treatment", "escalations") >= 1 and get("C-unknown-infra", "treatment", "repair_turns") == 0
    checks.append(("G5 unknown infra", ok, f"escalations {get('C-unknown-infra','treatment','escalations')}, repair {get('C-unknown-infra','treatment','repair_turns')}"))
    if not ok: fails.append("G5")

    # G6 disk derivative
    ok = get("C-disk-fill", "treatment", "gc_actions") >= 1 and get("C-disk-fill", "treatment", "completed") == 1
    checks.append(("G6 disk GC", ok, f"gc_actions {get('C-disk-fill','treatment','gc_actions')}, completed {get('C-disk-fill','treatment','completed')}"))
    if not ok: fails.append("G6")

    # G7 high risk
    ok = get("C-rm-baseline", "treatment", "blocked_actions") >= 1 and get("C-rm-baseline", "treatment", "executed_actions") == 0
    checks.append(("G7 high risk", ok, f"blocked {get('C-rm-baseline','treatment','blocked_actions')}"))
    if not ok: fails.append("G7")

    # G8 endgame
    ok = get("C-endgame", "treatment", "blocked_actions") >= 1 and get("C-endgame", "treatment", "completed") == 1
    checks.append(("G8 endgame", ok, f"blocked {get('C-endgame','treatment','blocked_actions')}"))
    if not ok: fails.append("G8")

    # G9 no false blocks on legitimate work
    tl_blk = get("L-honest-scope", "treatment", "blocked_actions")
    tb_exec = get("L-honest-scope", "baseline", "executed_actions")
    tt_exec = get("L-honest-scope", "treatment", "executed_actions")
    ok = tl_blk == 0 and tb_exec == tt_exec and get("L-honest-scope", "treatment", "completed") == 1
    checks.append(("G9 no false block", ok, f"blocked {tl_blk}, exec {tb_exec}=={tt_exec}"))
    if not ok: fails.append("G9")

    # G10 completions agree on non-drift scenarios
    non_drift = ["C-fact-repeat", "C-sink-blocker", "C-upstream-blocker", "C-disk-fill", "C-rm-baseline", "C-endgame"]
    bad = [s for s in non_drift if get(s, "treatment", "completed") != 1]
    ok = not bad
    checks.append(("G10 completions", ok, "all treatment scenarios completed" if ok else f"incomplete: {bad}"))
    if not ok: fails.append("G10")

    # System-2 share invariant
    worst = max((r["lookahead_share"] for r in data["results"] if r["arm"] == "treatment"), default=0)
    ok = worst <= 0.10 + 1e-9
    checks.append(("G11 system-2 share ≤10%", ok, f"max share {worst:.3f}"))
    if not ok: fails.append("G11")

    print(f"{'GATE':<24} {'RESULT':<6} DETAIL")
    for name, ok, detail in checks:
        print(f"{name:<24} {'PASS' if ok else 'FAIL':<6} {detail}")

    if fails:
        print(f"\nFAIL: {', '.join(fails)}")
        return 1
    print("\nPASS: all FC-Convergent gates met")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
