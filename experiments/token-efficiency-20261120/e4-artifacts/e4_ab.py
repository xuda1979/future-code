#!/usr/bin/env python3
"""E4 offline A/B: baseline client truncation vs deterministic distiller.

Arm A (baseline): current client behavior — verbatim below
DEFAULT_MAX_RESULT_SIZE_CHARS=50_000 per result and
MAX_TOOL_RESULTS_PER_MESSAGE_CHARS=32_000 per message (src/constants/toolLimits.ts).
Arm B: e4_distiller.DistillSession over the same fixtures in order.

Gates (any failure = harness exits non-zero, no verdict printed):
  G1 per-fixture design-intent checks (distiller behaves as designed)
  G2 root-cause recall: every labeled root-cause line of every fail fixture
     survives in the distilled output (ship bar: 100%)
  G3 pass-through guards: grep_requested / unknown_cmd_pass byte-identical
  G4 fail-safe negative controls: unrecognized shapes return ORIGINAL verbatim
  G5 distillation never inflates: len(distilled) <= len(original) per fixture

Ship bar (PLAN.md E4): R_i est-token drop >= 40% AND 100% recall (G2).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import e4_distiller as D  # noqa: E402


def est_tokens(text: str) -> int:
    """Proxy rule: int(len/3.5)+1 (estimate_tokens_from_chars)."""
    return int(len(text) / 3.5) + 1


# --- baseline arm: client truncation policy (toolLimits.ts) ----------------
PER_RESULT_CAP = 50_000       # DEFAULT_MAX_RESULT_SIZE_CHARS
PER_MESSAGE_CAP = 32_000      # MAX_TOOL_RESULTS_PER_MESSAGE_CHARS


def arm_a_render(fixtures: list) -> list:
    """Baseline: per-result cap then per-message aggregate cap (largest-first
    eviction). Corpus fixtures are one result per message, both far under cap,
    so this is verbatim — but the policy is applied, not assumed."""
    out = []
    for f in fixtures:
        c = f["content"]
        if len(c) > PER_RESULT_CAP:
            c = f"[result persisted to disk; {len(c)} chars exceeded per-result cap]"
        out.append(c)
    # per-message aggregate: corpus = one tool_result per message -> never fires;
    # apply the check honestly anyway
    for i, c in enumerate(out):
        if len(c) > PER_MESSAGE_CAP:
            out[i] = f"[result persisted to disk; {len(c)} chars exceeded per-message cap]"
    return out


def main() -> int:
    corpus = json.loads((HERE / "e4_corpus.json").read_text())
    fixtures = corpus["fixtures"]
    failures: list[str] = []

    def check(cond: bool, label: str):
        if not cond:
            failures.append(label)

    # ---------------- Arm B: distiller ----------------
    sess = D.DistillSession()
    distilled = [sess.process(f) for f in fixtures]

    # ---------------- G1: design-intent per fixture ----------------
    by_id = {f["id"]: i for i, f in enumerate(fixtures)}
    def d(fid: str) -> str:
        return distilled[by_id[fid]]
    def orig(fid: str) -> str:
        return fixtures[by_id[fid]]["content"]

    check(d("bun_test_pass") == (
        "EXIT 0 — bun test: 8 pass / 0 fail, 30 expect() calls, 8 tests across 1 file(s) [10.09s]"),
        f"G1 bun_test_pass summary mismatch: {d('bun_test_pass')!r}")
    check(d("pytest_repo_pass") == "EXIT 0 — tests: 5 passed in 0.178s (OK)",
          f"G1 pytest_repo_pass summary mismatch: {d('pytest_repo_pass')!r}")
    check(d("bun_test_fail").startswith("7 | test(\"add handles positive numbers\""),
          "G1 bun_test_fail keeps 3 context lines (incl. ^ pointer) before first error:")
    check(d("bun_test_fail").endswith("Exit code 1"), "G1 bun_test_fail keeps exit marker")
    check(d("pytest_fail").startswith("=================================== FAILURES"),
          "G1 pytest_fail starts at FAILURES section (session header dropped)")
    check(d("pytest_fail").endswith("Exit code 1"), "G1 pytest_fail keeps exit marker")
    check(d("chip_pass").startswith("EXIT 0 — chip-verification 'protocol-test': verdict PASS, 2 runs"),
          f"G1 chip_pass summary mismatch: {d('chip_pass')!r}")
    check(d("chip_fail").splitlines()[0] == "chip-verification 'protocol-test': verdict FAIL",
          "G1 chip_fail header line")
    check("uncovered: empty,full" in d("chip_fail"), "G1 chip_fail uncovered bins")
    check("evidenceDirectory: " in d("chip_fail"), "G1 chip_fail keeps evidenceDirectory pointer")
    check(d("read_first") == orig("read_first"), "G1 read_first must be byte-identical")
    check("already in context above" in d("read_second") and len(d("read_second")) < 200,
          "G1 read_second must collapse to a one-line pointer")
    check(d("read_second").count("export const") == 0,
          "G1 read_second pointer must not repeat file content")

    # ---------------- G2: root-cause recall on fail fixtures ----------------
    recall_total = recall_kept = 0
    for f in fixtures:
        if not f.get("is_fail"):
            continue
        got = distilled[by_id[f["id"]]]
        for label in f["root_cause"]:
            recall_total += 1
            if label in got:
                recall_kept += 1
            else:
                failures.append(f"G2 recall lost [{f['id']}]: {label!r}")
    check(recall_total == 10, f"G2 expected 10 labeled lines, found {recall_total}")

    # ---------------- G3: pass-through guards ----------------
    for fid in ("grep_requested", "unknown_cmd_pass"):
        check(d(fid) == orig(fid), f"G3 {fid} must be byte-identical")

    # ---------------- G4: fail-safe negative controls ----------------
    # (mutations of corpus fixtures — distiller must return them verbatim)
    bun_pass_unrecognized = orig("bun_test_pass").replace(
        "Ran 8 tests across 1 file. [10.09s]\n", "")
    check(D.distill_bun(bun_pass_unrecognized) == bun_pass_unrecognized,
          "G4 bun pass without Ran line must fall back verbatim")

    bun_fail_no_error_line = "weird crash\nExit code 1"
    check(D.distill_bun(bun_fail_no_error_line) == bun_fail_no_error_line,
          "G4 bun fail without error: line must fall back verbatim")

    chip_truncated = orig("chip_pass")[:400]
    check(D.distill_chip(chip_truncated) == chip_truncated,
          "G4 invalid JSON must fall back verbatim")

    chip_no_runs = json.dumps({"schema": 1, "verdict": "PASS"}) + "\n"
    check(D.distill_chip(chip_no_runs) == chip_no_runs,
          "G4 chip JSON missing runs must fall back verbatim")

    pytest_fail_no_section = "boom\nExit code 1"
    check(D.distill_pytest(pytest_fail_no_section) == pytest_fail_no_section,
          "G4 pytest fail without FAILURES section must fall back verbatim")

    # repeat read with CHANGED content (different sha) must NOT dedup
    sess2 = D.DistillSession()
    f1 = dict(fixtures[by_id["read_first"]])
    f2 = dict(f1)
    f2 = {**f2, "content": f2["content"].replace("50_000", "51_000")}
    out1, out2 = sess2.process(f1), sess2.process(f2)
    check(out1 == f1["content"] and out2 == f2["content"],
          "G4 changed-file repeat Read must not dedup (both verbatim)")

    # ---------------- G5: no inflation ----------------
    for f, got in zip(fixtures, distilled):
        check(len(got) <= len(f["content"]),
              f"G5 inflation on {f['id']}: {len(f['content'])} -> {len(got)}")

    if failures:
        print("GATE FAILURES:")
        for x in failures:
            print("  -", x)
        return 1

    # ---------------- Measurement ----------------
    arm_a = arm_a_render(fixtures)
    per = []
    for f, a, b in zip(fixtures, arm_a, distilled):
        per.append({
            "id": f["id"], "is_fail": f.get("is_fail", False),
            "baseline_chars": len(a), "distilled_chars": len(b),
            "baseline_tokens": est_tokens(a), "distilled_tokens": est_tokens(b),
            "verbatim": (b == f["content"]),
        })
    tot_a_c = sum(p["baseline_chars"] for p in per)
    tot_b_c = sum(p["distilled_chars"] for p in per)
    tot_a_t = sum(p["baseline_tokens"] for p in per)
    tot_b_t = sum(p["distilled_tokens"] for p in per)
    drop_c = 100.0 * (1 - tot_b_c / tot_a_c)
    drop_t = 100.0 * (1 - tot_b_t / tot_a_t)

    print(f"{'fixture':<18} {'base_ch':>8} {'dist_ch':>8} {'base_tok':>8} {'dist_tok':>8}  verbatim")
    for p in per:
        print(f"{p['id']:<18} {p['baseline_chars']:>8} {p['distilled_chars']:>8} "
              f"{p['baseline_tokens']:>8} {p['distilled_tokens']:>8}  {'yes' if p['verbatim'] else 'no'}")
    print(f"\nTOTAL chars: {tot_a_c} -> {tot_b_c}  (drop {drop_c:.1f}%)")
    print(f"TOTAL est tokens (len/3.5+1): {tot_a_t} -> {tot_b_t}  (drop {drop_t:.1f}%)")
    print(f"recall: {recall_kept}/{recall_total} root-cause lines kept")
    print(f"fail-safe controls: all verbatim (G4 pass)")
    bar = drop_t >= 40.0 and recall_kept == recall_total
    print(f"\nSHIP BAR (>=40% token drop AND 100% recall): "
          f"{'PASS — offline phase clears bar' if bar else 'FAIL — NO-SHIP per rule'}")

    results = {
        "schema": 1,
        "arms": {
            "A_baseline": "client truncation policy (50k per-result / 32k per-message caps; never fired — corpus under caps)",
            "B_distiller": "e4_distiller.DistillSession (deterministic, fail-safe)",
        },
        "token_rule": "int(len/3.5)+1",
        "per_fixture": per,
        "totals": {
            "baseline_chars": tot_a_c, "distilled_chars": tot_b_c, "char_drop_pct": round(drop_c, 1),
            "baseline_tokens": tot_a_t, "distilled_tokens": tot_b_t, "token_drop_pct": round(drop_t, 1),
        },
        "recall": {"kept": recall_kept, "total": recall_total},
        "gates": {"G1_design_intent": "pass", "G2_recall": "pass", "G3_passthrough": "pass",
                  "G4_failsafe_controls": "pass", "G5_no_inflation": "pass"},
        "ship_bar_offline": "PASS" if bar else "FAIL",
    }
    (HERE / "e4_ab_results.json").write_text(json.dumps(results, indent=1))
    print(f"\nwrote {HERE / 'e4_ab_results.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
