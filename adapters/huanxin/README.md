# Huanxin (焕新 / aihuanxin.cn) MCP adapter

Exposes the persistent aihuanxin.cn **train-dev environments** (ASI1 / ASI2 /
ASI3) to Future Code as MCP tools over **stdio**.

```
Future Code ──MCP stdio──▶ adapters/huanxin/mcp-server.ts ──loopback HTTP──▶ resident browser daemon
                                                                            (owns SSO + xterm shell)
```

## Why the daemon, not the raw platform API

The working, battle-tested transport inside this workspace is the resident
browser daemon (`quantum-gpt/browser-automation/huanxin_browser_daemon.js`). It
logs in, drives the platform's in-page `xterm` shell, refreshes SSO, and
retries/reconnects. It exposes that shell over **127.0.0.1 loopback HTTP**:

| route       | method | meaning                                         |
|-------------|--------|-------------------------------------------------|
| `/health`   | GET    | readiness, shell-surface, auth-drift, busy      |
| `/exec`     | POST   | `{command, waitMs}` → run in the env shell      |
| `/terminal` | GET    | current rendered terminal text (diagnostics)    |

This adapter is a thin, bounded client of that loopback surface. The **private
platform endpoints** (Keycloak login refresh, env start/stop, Jupyter ingress)
stay sealed inside the daemon. If aihuanxin.cn changes those endpoints, only the
daemon changes — these MCP tools keep the same contract.

## Tools

| tool                | purpose                                             |
|---------------------|-----------------------------------------------------|
| `list_environments` | health of ASI1/2/3 at once                          |
| `environment_health`| one env's daemon health                             |
| `run_shell`         | run a bash command; returns output + exit status    |
| `run_code`          | run `python3` / `node` / `bash` source over stdin   |
| `run_kernel`        | run Python in a persistent Jupyter kernel (fast)    |
| `read_file`         | read a file (base64 lossless; text or base64 out)   |
| `write_file`        | write a file (utf8 or base64; creates parent dirs)  |

### `run_shell` — the fast path

`run_shell` is the primary `huanxin("ASI1", "ls -lrt")` surface. The in-page
`xterm` shell is inherently slow (~**27 s** per command end-to-end). So the
tool routes the command through the **reused `run_kernel` fast path**: it runs
the command as a shell subprocess *inside the persistent Jupyter kernel*
(`buildShellViaKernelCode` in `commands.ts`), which measured **~0.2 s warm /
~2.7 s cold** on ASI1 whenever the kernel worker is up — a ~100× improvement.

- `transport: "kernel-subprocess"` — fast path (default when a kernel pool is
  available). Returns `exitStatus`, stdout/stderr, and `ok` (true only when the
  process exited 0).
- Daemon `xterm` fallback — used when the kernel path is unavailable or
  `HX_SHELL_FORCE_DAEMON=1`. Same output contract, `transport: "daemon"`.

The other side-effectful tools (`run_code`, `read_file`, `write_file`, and
`run_kernel`'s daemon fallback) each call the supervisor's `ensureReady` first,
so a dead or logged-out daemon is transparently restarted/re-authenticated.

### `run_kernel` — the fast + stable path

`run_kernel` runs Python in a **persistent Jupyter kernel** and keeps
variables/imports alive across calls (~180–300 ms warm). Three transports, tried
in order:

1. **CDP dedicated page** (`transport: "cdp"`) — attaches over Chrome DevTools
   Protocol to the daemon's already-authenticated Chrome, opens its *own* tab,
   and speaks the Jupyter WebSocket kernel protocol there. Because it never uses
   the daemon's xterm page, it is **immune to the daemon's shell lock**: it stays
   fast (~0.4 s) even while a long shell/training command holds the daemon, and
   each future-code session gets its **own dedicated kernel** on a shared env.
2. **In-daemon `/kernel`** (`transport: "daemon"`) — fallback for daemons where
   CDP is unavailable; serialized with the shell lock, so it can block.
3. **Stdin `python3`** over the shell — last resort, always available.

The CDP worker (`kernel-worker.cjs`) is spawned by `kernel-worker-client.ts` as a
`node` child (bun's CDP WebSocket client times out against the daemon's Chrome).
It auto-restarts on crash and drops its kernel after `HX_WORKER_IDLE_MS`
(default 10 min) so shared envs never accumulate orphaned kernels.

**Kernel hygiene**: `drop` *awaits* the Jupyter `DELETE /api/kernels/<id>`
before the worker exits (a fire-and-forget here leaked 50+ orphaned kernels on
a long-lived env, which eventually made kernel-create fail). If create still
fails transiently (server at kernel cap), the worker prunes clearly-dead
orphans (`connections:0`, idle > 30 min) and retries with backoff instead of
silently collapsing to the slow shell.

`env` is always one of `ASI1`, `ASI2`, `ASI3` (fail-closed for anything else).
Output is capped (256 KiB exec, 1 MiB read) so a runaway command can't flood the
model context.

## Supervisor — self-healing, keepalive, auto-login

`supervisor.ts` (`DaemonSupervisor`) keeps the resident daemons alive so the
tools above stay fast without manual intervention:

- **Auto-start** — `ensureReady(spec)` probes `/health`; if the daemon is dead
  it spawns it (`HX_DAEMON_SCRIPT`) and polls until `bootDeadlineMs`. The
  side-effectful tools call this before acting.
- **Auto-login** — on `authDrift`/logged-out it re-authenticates as
  `xuda1979`, in precedence order: (1) seed cookies from the local auth broker
  (`HUANXIN_AUTH_BROKER_PORT`, default 19090), else (2) run the captcha-solving
  auto-login script (`HX_AUTOLOGIN_SCRIPT`). Password precedence:
  `HUANXIN_LOGIN_PASSWORD` env > secrets file (`HX_SECRETS_FILE`, default
  `~/.codex/secrets/huanxin.env`).
- **Keepalive** — `startKeepalive()` periodically re-probes every env (and
  re-ensures a dead/logged-out one) on `HX_KEEPALIVE_MS` (default 120 s).
  The daemon itself already heartbeats/reloads its page; this adds a
  process-level watchdog for the whole env set.

Env vars: `HX_KEEPALIVE_MS`, `HX_SHELL_FORCE_DAEMON`, `HX_SECRETS_FILE`,
`HX_DAEMON_SCRIPT`, `HX_AUTOLOGIN_SCRIPT`, `HX_NODE`,
`HUANXIN_AUTH_BROKER_PORT`, `HUANXIN_LOGIN_PASSWORD`.

## Wiring into Future Code

Add to `~/.future.json` (user scope, applies to every project) pointing at the
stable launcher:

```json
{
  "mcpServers": {
    "huanxin": {
      "type": "stdio",
      "command": "/Users/daxu/software/future-code/adapters/huanxin/run-mcp.sh",
      "args": []
    }
  }
}
```

Prerequisite: the resident browser daemon for the target env must be running
(and logged in). `list_environments` reports which daemons are reachable / ready.

## Safety

- Talks only to `127.0.0.1`. Never contacts aihuanxin.cn directly.
- All user strings (commands, paths, content) are single-quoted exactly once for
  the POSIX shell; code is streamed via a quoted heredoc with no expansion.
- Read/write of binary and non-ASCII data is lossless via base64.
- No credentials are stored or logged by this adapter.

## Test

```sh
node --experimental-strip-types --test tests/huanxin/huanxin-adapter.test.ts
```

Covers the env registry, POSIX quoting, command builders, the strict base64
payload decoder, the loopback client (against a fake daemon, including
unreachable-daemon error mapping), and the MCP dispatch layer (driven over
InMemoryTransport with a fake client factory).
