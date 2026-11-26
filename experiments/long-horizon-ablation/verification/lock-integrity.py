#!/usr/bin/env python3
"""Stage-0 integrity locker: freeze SHA-256 digests of the blind Split B
contract, Split C contract and the out-of-process verifier into
source-integrity.json. Run once at Stage 0; verify_ablation.py re-checks
the digests before every gate decision (G0)."""
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
LOCK = ROOT / "experiments/long-horizon-ablation/source-integrity.json"

LOCKED_FILES = [
    "experiments/long-horizon-ablation/confirmation-contract.json",
    "experiments/long-horizon-ablation/negative-control-contract.json",
    "experiments/long-horizon-ablation/verification/verify_ablation.py",
]


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    locked = {}
    for rel in LOCKED_FILES:
        p = ROOT / rel
        if not p.is_file():
            print(f"missing locked file: {rel}", file=sys.stderr)
            return 1
        locked[rel] = sha256_of(p)
    manifest = {
        "schema": 1,
        "locked_at_commit": None,  # filled by caller (git rev-parse HEAD) when run in-repo
        "locked_files": locked,
    }
    LOCK.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print(json.dumps(manifest, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
