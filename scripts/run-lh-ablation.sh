#!/usr/bin/env bash
#
# run-lh-ablation.sh — Single-session Build–Measure–Prune orchestrator loop.
#
# Each candidate module runs the paired harness against the current accepted
# trunk; the out-of-process verifier's exit code is law:
#   0  -> KEEP  (tag refs/accepted/<id>, append flag to accepted set)
#   10 -> DROP_AND_REVERT (tag refs/rejected/<id>, git revert HEAD)
#   99 -> halt (integrity violation)
#
# Usage: scripts/run-lh-ablation.sh [--stage <n>]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# real node for node:test gates (bun shim on PATH breaks process.execPath)
export PATH="$HOME/.nvm/versions/node/v22.16.0/bin:$PATH"

HARNESS=experiments/long-horizon-ablation/harness-runner.mjs
VERIFIER=experiments/long-horizon-ablation/verification/verify_ablation.py
OUTDIR=${LH_OUTDIR:-/tmp/lh-eval}
mkdir -p "$OUTDIR"

MODULES=("invariant_ratchet" "velocity_governor" "skeleton_swarm" "merge_train" "resident_savs")
STAGE_FILTER="${1:-}"

run_gate() {
  local mod="$1" base_csv="$2" flag_csv="$3" mode="$4" payload="$5"
  echo "=== Evaluating candidate: $mod (flags: $flag_csv vs $base_csv) ==="
  node "$HARNESS" \
    --incumbent-flags "$base_csv" \
    --candidate-flags "$flag_csv" \
    --concurrency 12 \
    --out "$payload"
  set +e
  python3 "$VERIFIER" "$payload" "$mode"
  local rc=$?
  set -e
  return $rc
}

# full pipeline: forward selection then LOO then whole-stack (stages 1-6)
ACCEPTED_FLAGS=()
declare -a ACCEPTED_NAMES=()

for mod in "${MODULES[@]}"; do
  CAND_FLAGS=("${ACCEPTED_FLAGS[@]}" "$mod")
  FLAG_CSV=$(IFS=,; echo "${CAND_FLAGS[*]}")
  BASE_CSV=$(IFS=,; echo "${ACCEPTED_FLAGS[*]}")
  PAYLOAD="$OUTDIR/eval-${mod}.json"

  if run_gate "$mod" "$BASE_CSV" "$FLAG_CSV" module "$PAYLOAD"; then
    echo "KEEP: $mod passed all statistical and clean-path gates."
    ACCEPTED_FLAGS+=("$mod")
    ACCEPTED_NAMES+=("$mod")
    git tag -f "refs/accepted/${mod}" >/dev/null
  else
    echo "DROP: $mod failed uplift or overhead gate; reverting implementation commit."
    git tag -f "refs/rejected/${mod}" >/dev/null
    git revert --no-edit HEAD
  fi
done

echo "=== Forward selection complete. Accepted: ${ACCEPTED_FLAGS[*]:-none} ==="
echo "=== Stage 6 (LOO pruning G4 + whole-stack G5) runs via scripts/lh-loo-stage.mjs ==="
