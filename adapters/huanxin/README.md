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

`env` is always one of `ASI1`, `ASI2`, `ASI3` (fail-closed for anything else).
Output is capped (256 KiB exec, 1 MiB read) so a runaway command can't flood the
model context.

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
