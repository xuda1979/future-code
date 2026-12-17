#!/usr/bin/env bash
set -uo pipefail
#
# future-code.sh — the `future-code` command installed by install.sh.
#
# Reads the model endpoint URL + API key from `deepseek.env` (created by
# install.sh), launches a local Future->OpenAI proxy when the endpoint is
# OpenAI-compatible, and runs the source-built `future-code` binary against
# it. No URLs or API keys are hardcoded here or in the binary.
#
# Usage:
#   future-code --print "hi"   # headless one-shot
#   future-code                # interactive session
#   future-code --sessions     # list persistent sessions
#   future-code --attach ID    # reconnect after a terminal disconnect
#   future-code --detach -- COMMAND...  # persistent unattended command
#   future-code --list-models  # list all CMRI + Huanxin models
#                               # (default: cmri GLM-5.3)
# --------------------------------------------------------------------------- #
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:$PATH"

# ─── Locate this folder even when invoked through a symlink on PATH ──────── #
resolve_symlink() {
  local target="$1" link
  while [[ -L "$target" ]]; do
    link="$(readlink "$target")"
    case "$link" in
      /*) target="$link" ;;
      *) target="$(dirname "$target")/$link" ;;
    esac
  done
  printf '%s\n' "$target"
}
SOURCE_FILE="$(resolve_symlink "${BASH_SOURCE[0]}")"
case "$SOURCE_FILE" in
  /*) ;;
  *) SOURCE_FILE="$PWD/$SOURCE_FILE" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "$SOURCE_FILE")" && pwd -P)"

# Local endpoint setup must work even if the old provider/config is broken.
# Bypass persistent sessions, config sourcing, proxy startup and model defaults.
if [[ "${1:-}" == --model-endpoint ]]; then
  BIN="${FUTURE_CODE_BIN:-${SCRIPT_DIR}/future-code}"
  if [[ ! -x "$BIN" ]]; then
    echo "error: build the future-code binary before configuring model endpoints." >&2
    exit 2
  fi
  exec "$BIN" "$@"
fi

# Session control runs before model configuration: reconnect/inspect/stop still
# work if credentials expire. The session owns this wrapper AND its API proxy.
#
# Explicit session subcommands always dispatch to the session driver — even from
# inside a persistent session (FUTURE_CODE_SESSION_CHILD=1). Only the *implicit*
# auto-persist below is child-gated, because a child must not recurse into a new
# session. Gating every subcommand on the marker made `future-code --detach` /
# `--sessions` / `--attach` inside a session fall through to the binary, which
# rejects the flag ("unknown option '--detach'").
case "${1:-}" in
  --persist|--detach|--sessions|--attach|--session-status|--session-log|--stop-session|--gc)
    exec python3 "$SCRIPT_DIR/src/terminal/sessions.py" "$SOURCE_FILE" "$@"
    ;;
  --foreground)
    if [[ "${FUTURE_CODE_SESSION_CHILD:-}" != 1 ]]; then
      shift
    fi
    ;;
  *)
    if [[ "${FUTURE_CODE_SESSION_CHILD:-}" != 1 ]]; then
      PERSIST_SESSION=1
      for arg in "$@"; do
        case "$arg" in
          -p|--print|--help|-h|--version|-v|-V|--list-models|--models|--ops|--input-format|--input-format=*|--output-format|--output-format=*)
            PERSIST_SESSION=0 ;;
        esac
      done
      # Protect every interactive terminal, including browser shells which may
      # not advertise SSH_CONNECTION. Existing tmux/screen sessions already own
      # their PTY; pipes and structured/headless IO retain their exact behavior.
      if [[ "$PERSIST_SESSION" == 1 && "${FUTURE_CODE_PERSIST:-1}" != 0 &&
            -t 0 && -t 1 && -z "${TMUX:-}" && -z "${STY:-}" ]]; then
        exec python3 "$SCRIPT_DIR/src/terminal/sessions.py" "$SOURCE_FILE" --persist "$@"
      fi
    fi
    ;;
esac

# ─── 1. Load config (URL + API key live in this folder) ──────────────────── #
CONFIG_FILE="${FUTURE_CODE_CONFIG_FILE:-${SCRIPT_DIR}/deepseek.env}"
if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "error: config file not found: $CONFIG_FILE" >&2
  echo "       Run ./install.sh in $SCRIPT_DIR to set the URL + API key." >&2
  exit 2
fi
set +u
# shellcheck disable=SC1090
source "$CONFIG_FILE"
set -u

API_KEY="${FUTURE_CODE_API_KEY:-${DEEPSEEK_API_KEY:-}}"
BASE_URL="${FUTURE_CODE_BASE_URL:-${DEEPSEEK_BASE_URL:-}}"
MODEL="${FUTURE_CODE_MODEL:-${DEEPSEEK_MODEL_NAME:-GLM-5.3}}"
SMALL_MODEL="${FUTURE_CODE_SMALL_MODEL:-${FUTURE_SMALL_FAST_MODEL:-${DEEPSEEK_SMALL_MODEL_NAME:-$MODEL}}}"
SUBAGENT_MODEL="${FUTURE_CODE_SUBAGENT_MODEL:-$SMALL_MODEL}"
EFFORT="${FUTURE_CODE_EFFORT_LEVEL:-${DEEPSEEK_EFFORT_LEVEL:-medium}}"
APPCODE="${FUTURE_CODE_APPCODE:-${DEEPSEEK_APPCODE:-}}"
MAX_INPUT_CHARS="${FUTURE_CODE_MAX_INPUT_CHARS:-${MAX_INPUT_CHARS:-440000}}"

case "$EFFORT" in
  low|medium|high|max) ;;
  *)
    echo "error: FUTURE_CODE_EFFORT_LEVEL must be one of low, medium, high, max (got '$EFFORT')" >&2
    exit 2
    ;;
esac

# ─── 1b. Per-request side-route env (optional) ───────────────────────────── #
# The proxy can reroute individual `dp4` / `GLM-5.3-Flash-W8A8` requests to
# their aihuanxin subscriptions (see request_routes_to_dp4 /
# request_routes_to_glm53flash in future_huanxin_future_proxy.py).
# It needs HUANXIN_DP4_* / HUANXIN_GLM53FLASH_* (base URL + API key, plus the
# optional UPSTREAM_MODEL / MAX_INPUT_CHARS) in its own env. Pull them from
# ~/.codex/secrets/huanxin.env WITHOUT clobbering vars the caller may already
# have exported: parse the file with a subshell awk and only export values for
# names that are not already set.
if [[ -f "${HOME}/.codex/secrets/huanxin.env" ]]; then
  while IFS='=' read -r _dp4_var _dp4_val; do
    [[ -z "$_dp4_var" ]] && continue
    # Strip one pair of surrounding double quotes, if present.
    _dp4_val="${_dp4_val#\"}"
    _dp4_val="${_dp4_val%\"}"
    if [[ -z "${!_dp4_var:-}" ]]; then
      export "${_dp4_var}=${_dp4_val}"
    fi
  done < <(
    awk '
      /^export[[:space:]]+HUANXIN_(DP4|GLM53FLASH)_/ {
        line = $0
        sub(/^export[[:space:]]+/, "", line)
        print line
      }
    ' "${HOME}/.codex/secrets/huanxin.env"
  )
fi
unset _dp4_var _dp4_val

if [[ -z "$API_KEY" ]]; then
  echo "error: API key is not set in $CONFIG_FILE" >&2
  exit 2
fi
if [[ -z "$BASE_URL" ]]; then
  echo "error: Base URL is not set in $CONFIG_FILE" >&2
  exit 2
fi

# ─── 1c. Never route the upstream gateways through a system proxy ───────── #
# Python's urllib (the local proxy's HTTP client) and Bun honor
# http_proxy/https_proxy from the environment, but unlike curl they do not
# understand CIDR entries in no_proxy (e.g. 192.168.0.0/16). A configured
# system proxy therefore intercepts — and when it is down, breaks — the hop
# to the LAN gateway with 502s ("upstream_connection_error"). Pin the
# endpoint's exact host into no_proxy/NO_PROXY so both the local proxy
# (proxied mode) and the binary (direct mode) always reach the upstream
# directly. Side-route upstreams (HUANXIN_*_BASE_URL, e.g. the aihuanxin dp4
# host) are pinned too: those requests are made by the same Python urllib and
# were otherwise sent through the system proxy, which produced the same 502s
# even though the host is directly reachable.
if command -v python3 >/dev/null 2>&1; then
  NO_PROXY_ADD="$(python3 - "$BASE_URL" <<'PY'
import os
import sys
import urllib.parse

values = [sys.argv[1]]
values.extend(
    value
    for key, value in os.environ.items()
    if key.startswith("HUANXIN_") and key.endswith("_BASE_URL")
)
hosts = []
for value in values:
    host = urllib.parse.urlparse(value).hostname or ""
    if host and host not in hosts:
        hosts.append(host)
print(",".join(hosts))
PY
)"
  if [[ -n "$NO_PROXY_ADD" ]]; then
    export no_proxy="${no_proxy:+${no_proxy},}${NO_PROXY_ADD}"
    export NO_PROXY="${NO_PROXY:+${NO_PROXY},}${NO_PROXY_ADD}"
  fi
fi

# ─── 2. Find the source-built binary + proxy script ──────────────────────── #
BIN="${FUTURE_CODE_BIN:-${SCRIPT_DIR}/future-code}"
if [[ ! -x "$BIN" ]]; then
  echo "error: binary '$BIN' not found." >&2
  echo "       Run ./install.sh in $SCRIPT_DIR to build it." >&2
  exit 2
fi
PROXY_SCRIPT="${SCRIPT_DIR}/future_huanxin_future_proxy.py"
PROXY_PID=""
PROXY_PORT=""
# Supervision: a dead loopback proxy must be restarted, not left to produce a
# multi-hour ConnectionRefused storm in the session (observed: 345 futile
# retries over ~2h49m against a crashed proxy with no restart). PROXY_SUP_PID
# owns a respawn loop that watches this wrapper's PID and exits with it.
# Mirrors the installed homebrew launcher's huanxin-proxy-supervisor so both
# launch paths behave alike.
PROXY_SUP_PID=""
PROXY_PID_FILE=""

cleanup_proxy() {
  # Deterministic teardown, robust against the supervisor's 0.5s respawn poll.
  # A graceful TERM to the supervisor races its loop (the trap can fire while
  # sup_child is empty mid-respawn, orphaning a proxy — observed). Instead read
  # the published proxy PID first, SIGKILL the supervisor so its trap can never
  # interleave, then SIGKILL the recorded proxy. A final port-based sweep
  # catches the microsecond window between spawn and pidfile write.
  local child=""
  if [[ -n "$PROXY_PID_FILE" && -f "$PROXY_PID_FILE" ]]; then
    child="$(cat "$PROXY_PID_FILE" 2>/dev/null || true)"
  fi
  if [[ -n "$PROXY_SUP_PID" ]]; then
    kill -9 "$PROXY_SUP_PID" >/dev/null 2>&1 || true
    wait "$PROXY_SUP_PID" >/dev/null 2>&1 || true
    PROXY_SUP_PID=""
  fi
  if [[ -n "$PROXY_PID_FILE" ]]; then
    rm -f "$PROXY_PID_FILE" 2>/dev/null || true
  fi
  if [[ -n "$child" ]]; then
    kill -9 "$child" >/dev/null 2>&1 || true
  fi
  if [[ -n "$PROXY_PORT" ]] && command -v lsof >/dev/null 2>&1; then
    local lp
    lp="$(lsof -nP -tiTCP:"$PROXY_PORT" -sTCP:LISTEN 2>/dev/null | head -1)"
    [[ -n "$lp" ]] && kill -9 "$lp" >/dev/null 2>&1 || true
  fi
  if [[ -n "$PROXY_PID" ]]; then
    kill "$PROXY_PID" >/dev/null 2>&1 || true
    wait "$PROXY_PID" >/dev/null 2>&1 || true
    PROXY_PID=""
  fi
}
trap cleanup_proxy EXIT INT TERM

free_local_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

# ─── 3. Decide direct vs proxied and launch accordingly ──────────────────── #
# If the upstream is Future-compatible (path ends in /future), talk to
# it directly. Otherwise route through the local Future->OpenAI proxy
# (e.g. Huanxin dp4 deployments, which speak the OpenAI chat API).
case "$BASE_URL" in
  */future)
    DIRECT=1
    ;;
  *)
    DIRECT=0
    ;;
esac

if [[ "$DIRECT" -eq 0 ]]; then
  if [[ ! -f "$PROXY_SCRIPT" ]]; then
    echo "error: proxy script not found at $PROXY_SCRIPT" >&2
    exit 2
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "error: python3 is required to proxy the OpenAI-compatible endpoint" >&2
    exit 2
  fi
  PROXY_PORT="$(free_local_port)"
  LOG_FILE="${TMPDIR:-/tmp}/future-code-proxy-${PROXY_PORT}.log"
  AUTH="Bearer"
  # Pass credentials through the environment, never argv. Process command
  # lines are routinely visible to local inspection/debugging tools.
  export HUANXIN_PROXY_UPSTREAM_TOKEN="$AUTH $API_KEY"
  if [[ -n "$APPCODE" ]]; then
    export HUANXIN_PROXY_APPCODE="$APPCODE"
  else
    unset HUANXIN_PROXY_APPCODE
  fi
  # The proxy appends "/v1/chat/completions" to the upstream URL itself, so a
  # base URL that already carries the "/v1" suffix (e.g. the CMRI gateway's
  # http://172.23.31.2/token/v1) must be trimmed back — otherwise requests hit
  # ".../v1/v1/chat/completions" and the gateway 404s with "model not found".
  UPSTREAM_URL="${BASE_URL%/v1}"
  echo "future-code: starting local proxy on port $PROXY_PORT (log: $LOG_FILE)" >&2
  # Respawn supervisor: keep the loopback proxy alive for the whole session. The
  # proxy is a local child process that can be OOM-killed or crash; without a
  # restart the session then hammers a dead socket and shows hour-scale stalls
  # (observed: 345 ECONNREFUSED retries over ~2h49m). The supervisor watches the
  # wrapper's own PID ($$) and restarts the proxy whenever it exits, then exits
  # itself the moment the wrapper disappears — no trap needed, so a respawn that
  # races wrapper exit cannot orphan a proxy. Credentials travel via the exported
  # HUANXIN_PROXY_* environment, never argv.
  future_code_supervisor_pid=$$
  PROXY_PID_FILE="${TMPDIR:-/tmp}/future-code-proxy-${PROXY_PORT}.pid"
  rm -f "$PROXY_PID_FILE" 2>/dev/null || true
  (
    # Detach from the wrapper's stdio pipes. If the supervisor inherited them,
    # a caller that waits for EOF on the wrapper's stderr (tests, `$(...)`,
    # pipes) would block forever after the binary exits because the long-lived
    # supervisor still holds the write end. Route supervisor/proxy chatter to
    # the proxy log instead.
    exec </dev/null >>"$LOG_FILE" 2>&1
    trap '' HUP
    sup_child=""
    sup_cleanup() { [[ -n "$sup_child" ]] && kill "$sup_child" 2>/dev/null; rm -f "$PROXY_PID_FILE" 2>/dev/null; exit 0; }
    trap sup_cleanup TERM INT
    while kill -0 "$future_code_supervisor_pid" 2>/dev/null; do
      python3 "$PROXY_SCRIPT" \
        --host 127.0.0.1 --port "$PROXY_PORT" \
        --upstream-url "$UPSTREAM_URL" \
        --model-name "$MODEL" \
        --max-input-chars "$MAX_INPUT_CHARS" >>"$LOG_FILE" 2>&1 </dev/null &
      sup_child=$!
      # Publish the live proxy PID so cleanup_proxy can reap it synchronously
      # on wrapper exit instead of racing the respawn poll.
      echo "$sup_child" >"$PROXY_PID_FILE" 2>/dev/null || true
      while kill -0 "$sup_child" 2>/dev/null; do
        kill -0 "$future_code_supervisor_pid" 2>/dev/null || sup_cleanup
        sleep 0.5
      done
      wait "$sup_child" 2>/dev/null
      sup_child=""
      rm -f "$PROXY_PID_FILE" 2>/dev/null || true
      kill -0 "$future_code_supervisor_pid" 2>/dev/null || break
      echo "future-code: local proxy exited; restarting (log: $LOG_FILE)" >&2
      sleep 0.5
    done
  ) &
  PROXY_SUP_PID=$!
  ENDPOINT="http://127.0.0.1:${PROXY_PORT}"
  local_key="local-proxy"
  echo "future-code: waiting for proxy to be ready..." >&2
  ready=0
  for _ in $(seq 1 50); do
    if curl -fsS "http://127.0.0.1:${PROXY_PORT}/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! kill -0 "$PROXY_SUP_PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if [[ "$ready" -eq 0 ]]; then
    echo "error: local proxy did not become ready (see $LOG_FILE)" >&2
    exit 1
  fi
  echo "future-code: proxy ready on $ENDPOINT" >&2
else
  ENDPOINT="$BASE_URL"
  local_key="$API_KEY"
  echo "future-code: connecting directly to $ENDPOINT" >&2
fi

echo "future-code: binary=$BIN" >&2

# ─── 4. Launch the binary ────────────────────────────────────────────────── #
export FUTURE_CODE_PROVIDER_MANAGED_BY_HOST=1
export FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="${FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-1}"
export DISABLE_TELEMETRY="${DISABLE_TELEMETRY:-1}"
export FUTURE_BASE_URL="$ENDPOINT"
# Auth: export ONLY the API key. Setting both FUTURE_API_KEY and
# FUTURE_AUTH_TOKEN triggers the binary's auth-conflict banner in the REPL
# ("Both a token and an API key are set. This may lead to unexpected
# behavior.") — the claude wrapper avoids this by unsetting the token.
unset FUTURE_AUTH_TOKEN
export FUTURE_API_KEY="$local_key"
export FUTURE_MODEL="$MODEL"
# Preserve explicitly configured role models instead of collapsing every role
# onto the main model. This lets cheap helper/subagent work use a faster route.
export FUTURE_SMALL_FAST_MODEL="$SMALL_MODEL"
export FUTURE_DEFAULT_HAIKU_MODEL="${FUTURE_DEFAULT_HAIKU_MODEL:-$SMALL_MODEL}"
export FUTURE_DEFAULT_SONNET_MODEL="${FUTURE_DEFAULT_SONNET_MODEL:-$MODEL}"
export FUTURE_DEFAULT_OPUS_MODEL="${FUTURE_DEFAULT_OPUS_MODEL:-$MODEL}"
export FUTURE_CODE_SUBAGENT_MODEL="$SUBAGENT_MODEL"
# Interactive sessions should fail visibly rather than sleep/retry forever.
# Durable Foundry/Swarm objectives have their own replay-safe provider recovery.
export FUTURE_CODE_UNATTENDED_RETRY="${FUTURE_CODE_UNATTENDED_RETRY:-0}"
export FUTURE_CODE_EFFORT_LEVEL="$EFFORT"
# Exec only when nothing owns a background process. In proxied mode the respawn
# supervisor (PROXY_SUP_PID) owns the proxy, so PROXY_PID may be empty yet the
# shell still has children to reap — execing here would discard the EXIT trap
# and strand the supervisor/proxy.
if [[ -z "$PROXY_PID" && -z "$PROXY_SUP_PID" ]]; then
  exec "$BIN" --model "$MODEL" --effort "$EFFORT" "$@"
fi

# Keep the proxy's owner alive until the binary exits. Replacing this shell
# with exec would discard its EXIT trap and leave the proxy running forever.
BIN_PID=""
PENDING_SIGNAL=""
forward_signal() {
  PENDING_SIGNAL="$1"
  [[ -n "$BIN_PID" ]] && kill -s "$1" "$BIN_PID" >/dev/null 2>&1 || true
}
trap 'forward_signal INT' INT
trap 'forward_signal TERM' TERM
trap 'forward_signal HUP' HUP
(
  # Async shell commands otherwise inherit SIGINT ignored. Preserve normal
  # terminal signals and explicitly retain stdin for the interactive REPL.
  trap - INT TERM HUP
  exec "$BIN" --model "$MODEL" --effort "$EFFORT" "$@"
) <&0 &
BIN_PID=$!
[[ -n "$PENDING_SIGNAL" ]] && forward_signal "$PENDING_SIGNAL"
while :; do
  wait "$BIN_PID"
  BIN_STATUS=$?
  # A trap can interrupt wait before the child handles the forwarded signal.
  # Drain it before EXIT cleanup, preserving its actual exit status.
  kill -0 "$BIN_PID" >/dev/null 2>&1 || break
done
BIN_PID=""
exit "$BIN_STATUS"
