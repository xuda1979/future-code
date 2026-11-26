#!/usr/bin/env bash
#
# lh-shadow-session.sh — Launch a real long-horizon session with the accepted
# S* stack running in SHADOW (observe-only) mode for the >72h canary.
#
# The session runs with default behavior; S* mechanisms compute decisions
# and journal telemetry to .control/lh-shadow.jsonl but never mutate the
# session (no trace injection, no bans, no kills). The canary verdict is
# evaluated by shadow-canary.mjs over the rolling window.
#
# Promotion rule: after 72h of HEALTHY shadow telemetry (zero kernel faults,
# mean clean-path tax <= +3%), promote S* to default-on via settings.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

export PATH="$HOME/.nvm/versions/node/v22.16.0/bin:$PATH"

# Accepted S* stack (G4 LOO result; merge_train pruned at 7.6% < 8%)
export FUTURE_CODE_LH_FLAGS="invariant_ratchet,velocity_governor,skeleton_swarm,resident_savs"
# Shadow mode: observe-only telemetry, never mutate the session.
export FUTURE_CODE_LH_SHADOW=1

echo "[lh-shadow] S* stack: $FUTURE_CODE_LH_FLAGS (shadow observe-only)"
echo "[lh-shadow] telemetry: .control/lh-shadow.jsonl"
exec "$@"
