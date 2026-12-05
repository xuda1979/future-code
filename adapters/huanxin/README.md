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
| `read_file`         | read a file (base64 lossless; text or base64 out)   |
| `write_file`        | write a file (utf8 or base64; creates parent dirs)  |

`env` is always one of `ASI1`, `ASI2`, `ASI3` (fail-closed for anything else).
Output is capped (256 KiB exec, 1 MiB read) so a runaway command can't flood the
model context.

## Wiring into Future Code

Add to a project's `.mcp.json` (or user settings), pointing at this repo:

```json
{
  "mcpServers": {
    "huanxin": {
      "command": "node",
      "args": [
        "--experimental-strip-types",
        "/Users/daxu/software/future-code/adapters/huanxin/mcp-server.ts"
      ]
    }
  }
}
```

Prerequisite: the resident browser daemon for the target env must be running
(and logged in). Start/restart it with the quantum-gpt helpers, e.g.
`node quantum-gpt/browser-automation/huanxin_browser_daemon.js ASI1`.
`list_environments` reports which daemons are reachable / ready.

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
