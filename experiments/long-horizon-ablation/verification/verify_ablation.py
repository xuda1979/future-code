#!/usr/bin/env python3
"""Out-of-process tamper-checked statistical gate for long-horizon productivity."""
import hashlib, json, math, random, sys
from pathlib import Path
from statistics import median

INTEGRITY_LOCK = Path("experiments/long-horizon-ablation/source-integrity.json")

def verify_integrity() -> None:
    manifest = json.loads(INTEGRITY_LOCK.read_text())
    for rel_path, expected_sha in manifest["locked_files"].items():
        actual_sha = hashlib.sha256(Path(rel_path).read_bytes()).hexdigest()
        if actual_sha != expected_sha:
            print(f"TAMPER_DETECTED: {rel_path}", file=sys.stderr)
            sys.exit(99)

def paired_geomean_ratios(base_runs: list[dict], cand_runs: list[dict]) -> list[float]:
    by_id = {r["workload_id"]: r for r in base_runs}
    ratios = []
    for c in cand_runs:
        b = by_id[c["workload_id"]]
        p_b = max(b["retained_epoch24_score"] / max(b["equiv_hours"], 1e-6), 1e-6)
        p_c = max(c["retained_epoch24_score"] / max(c["equiv_hours"], 1e-6), 1e-6)
        ratios.append(p_c / p_b)
    return ratios

def bootstrap_geomean_lcb(ratios: list[float], iters: int = 10_000, seed: int = 20261125) -> float:
    rng = random.Random(seed)
    n = len(ratios)
    log_r = [math.log(r) for r in ratios]
    samples = sorted(
        math.exp(sum(rng.choice(log_r) for _ in range(n)) / n)
        for _ in range(iters)
    )
    return samples[int(0.05 * iters)]  # One-sided 95% lower confidence bound

def sign_rank_one_sided_p(ratios: list[float]) -> float:
    diffs = [math.log(r) for r in ratios if abs(math.log(r)) > 1e-12]
    n = len(diffs)
    if n == 0:
        return 1.0
    ranked = sorted( enumerate( sorted(diffs, key=abs), start=1 ), key=lambda x: x[0] )
    w_plus = sum(rank for rank, d in ranked if d > 0)
    mean = n * (n + 1) / 4.0
    std = math.sqrt(n * (n + 1) * (2 * n + 1) / 24.0)
    z = (w_plus - mean - 0.5) / max(std, 1e-9)
    return 0.5 * math.erfc(z / math.sqrt(2.0))

def evaluate_gate(payload_path: Path, mode: str) -> int:
    verify_integrity()
    data = json.loads(payload_path.read_text())
    ratios = paired_geomean_ratios(data["incumbent_split_b"], data["candidate_split_b"])
    geomean = math.exp(sum(math.log(r) for r in ratios) / len(ratios))
    lcb95 = bootstrap_geomean_lcb(ratios)
    p_val = sign_rank_one_sided_p(ratios)

    base_retained = sum(r["retained_epoch24_score"] for r in data["incumbent_split_b"])
    cand_retained = sum(r["retained_epoch24_score"] for r in data["candidate_split_b"])
    base_ptok = sum(r["retained_epoch24_score"] for r in data["incumbent_split_b"]) / (
        sum(r["total_tokens"] for r in data["incumbent_split_b"]) / 1e6
    )
    cand_ptok = sum(r["retained_epoch24_score"] for r in data["candidate_split_b"]) / (
        sum(r["total_tokens"] for r in data["candidate_split_b"]) / 1e6
    )

    clean_time_tax = median(
        c["wall_sec"] / max(b["wall_sec"], 1e-6) - 1.0
        for b, c in zip(data["incumbent_split_c"], data["candidate_split_c"])
    )
    clean_tok_tax = median(
        c["total_tokens"] / max(b["total_tokens"], 1) - 1.0
        for b, c in zip(data["incumbent_split_c"], data["candidate_split_c"])
    )

    min_gm = 2.00 if mode == "final_stack" else 1.15
    min_lcb = 1.80 if mode == "final_stack" else 1.06
    keep = (
        geomean >= min_gm
        and lcb95 >= min_lcb
        and p_val < 0.025
        and cand_retained >= base_retained
        and cand_ptok >= base_ptok
        and clean_time_tax <= 0.05
        and clean_tok_tax <= 0.05
    )

    verdict = {
        "mode": mode,
        "geomean_speedup": round(geomean, 4),
        "lcb95_speedup": round(lcb95, 4),
        "p_value": round(p_val, 6),
        "retained_score_delta": cand_retained - base_retained,
        "token_efficiency_ratio": round(cand_ptok / max(base_ptok, 1e-9), 4),
        "clean_path_time_tax": round(clean_time_tax, 4),
        "clean_path_token_tax": round(clean_tok_tax, 4),
        "decision": "KEEP" if keep else "DROP_AND_REVERT",
    }
    print(json.dumps(verdict, indent=2))
    return 0 if keep else 10

if __name__ == "__main__":
    sys.exit(evaluate_gate(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "module"))
