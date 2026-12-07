#!/usr/bin/env bash
# Stable launcher for the Huanxin MCP adapter (registered at user scope in
# ~/.future.json so EVERY future-code session, under ANY repo, can reach
# ASI1/2/3). Resolves bun from a stable install path (never a session-scoped
# fnm_multishells path, which is absent under launchd/other sessions).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BUN="${HUANXIN_BUN:-}"
if [ -z "$BUN" ] || [ ! -x "$BUN" ]; then
  for cand in \
    /Users/daxu/.bun/bin/bun \
    /Users/daxu/.local/share/fnm/node-versions/*/installation/bin/bun; do
    if [ -x "$cand" ]; then BUN="$cand"; break; fi
  done
fi
if [ -z "$BUN" ]; then
  echo "[huanxin-mcp] fatal: bun not found" >&2
  exit 1
fi

exec "$BUN" "$HERE/mcp-server.ts" "$@"
