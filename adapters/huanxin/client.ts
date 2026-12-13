/**
 * Loopback client for a Huanxin resident browser daemon.
 *
 * Talks ONLY to 127.0.0.1:<port>. The daemon (huanxin_browser_daemon.js) owns
 * the browser, SSO session, env shell and retry/reconnect policy; this client
 * is a thin, bounded wrapper. All network failures become typed errors so the
 * MCP layer can report them to the model without crashing.
 */
import { type EnvSpec, loopbackBaseUrl } from "./envs.ts";

/** Daemon /health payload (subset we rely on; extra keys are passed through). */
export interface DaemonHealth {
  ok: boolean;
  ready: boolean;
  startupState: "booting" | "ready" | "error" | string;
  startupError: string | null;
  env: string;
  port: number;
  pid: number;
  uptime: number;
  commandCount: number;
  busy: boolean;
  busyAgeMs: number;
  shellSurfaceReady: boolean;
  authDriftDetected: boolean;
  currentUrl: string | null;
  healthSummary: string;
  [key: string]: unknown;
}

/** Daemon /exec payload (subset). */
export interface DaemonExecResult {
  ok: boolean;
  envName: string;
  command: string;
  output: string;
  commandStatus: number | null;
  commandOk: boolean;
  durationMs: number;
  error?: string;
  [key: string]: unknown;
}

/** Daemon /kernel payload (subset). */
export interface DaemonKernelResult {
  ok: boolean;
  envName: string;
  /** Wall-clock exec latency inside the page, in ms. */
  ms: number;
  /** Streamed stdout/stderr captured during the exec. */
  output: string;
  /** Value of the final expression (execute_result text/plain), if any. */
  result?: string;
  err?: string;
  error?: string;
}

export class HuanxinClientError extends Error {
  readonly kind: "unreachable" | "timeout" | "http" | "bad_json" | "daemon";
  readonly status?: number;
  constructor(
    kind: HuanxinClientError["kind"],
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "HuanxinClientError";
    this.kind = kind;
    this.status = status;
  }
}

export interface DaemonClientOptions {
  /** Override loopback host (tests only; production is always 127.0.0.1). */
  host?: string;
  /** Per-request socket timeout. */
  timeoutMs?: number;
}

export class DaemonClient {
  private readonly base: string;
  private readonly timeoutMs: number;

  constructor(spec: EnvSpec, opts: DaemonClientOptions = {}) {
    this.base = loopbackBaseUrl(spec, opts.host ?? "127.0.0.1");
    this.timeoutMs = opts.timeoutMs ?? 600_000;
  }

  /** GET /health — never throws on HTTP status; throws only on no transport. */
  async health(): Promise<DaemonHealth> {
    return this.getJson<DaemonHealth>("/health", 10_000);
  }

  /** POST /exec — runs `command` in the env's interactive shell. Bounded. */
  async exec(command: string, waitMs: number): Promise<DaemonExecResult> {
    return this.postJson<DaemonExecResult>("/exec", { command, waitMs }, waitMs + 30_000);
  }

  /**
   * POST /kernel — executes Python in the env's Jupyter kernel fast path
   * (~150-250ms warm vs 0.5-2.7s xterm). The kernel protocol runs inside the
   * daemon's already-authenticated browser page, so the one-time OAuth2 login
   * in the persistent profile is reused with no re-login.
   *
   * NO per-session isolation on this path: the current daemon ignores
   * `sessionId`, serves ONE shared kernel per env (adopting the first idle
   * kernel it finds) and serializes /kernel calls behind its global shell
   * lock — so namespace state persists across every session sharing the env
   * and concurrent calls queue. `sessionId` is still sent as a stable
   * identifier for daemons that support it. True per-session isolation comes
   * from the CDP dedicated-page path (KernelWorkerPool), which gives each MCP
   * process its own page + kernel per env.
   */
  async kernel(code: string, timeoutMs?: number, sessionId?: string): Promise<DaemonKernelResult> {
    const wait = timeoutMs ?? 60_000;
    return this.postJson<DaemonKernelResult>(
      "/kernel",
      { code, timeoutMs: wait, ...(sessionId ? { sessionId } : {}) },
      wait + 60_000,
    );
  }

  /** POST /kernel/drop — release this session's kernel (session cleanup). */
  async kernelDrop(sessionId: string): Promise<void> {
    await this.postJson<{ ok: boolean }>("/kernel/drop", { sessionId }, 15_000).catch(() => {});
  }

  /** GET /terminal — current rendered terminal text (diagnostics). */
  async terminal(): Promise<string> {
    const res = await this.getJson<{ ok: boolean; terminal: string }>("/terminal", 30_000);
    return res.terminal;
  }

  private async getJson<T>(path: string, timeoutMs: number): Promise<T> {
    return this.requestJson<T>("GET", path, undefined, timeoutMs);
  }

  private async postJson<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
    return this.requestJson<T>("POST", path, body, timeoutMs);
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<T> {
    const url = this.base + path;
    const budget = Math.min(timeoutMs, this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(budget),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        // Our OWN budget fired against a daemon that accepted the connection:
        // it is alive; the request may just be queued behind the daemon's
        // serial shell lock. Labeling this "unreachable" sent sessions off to
        // inspect/restart a healthy daemon (live: ASI4 2026-12-10, six
        // 62-280s "unreachable" failures on a daemon with days of uptime).
        throw new HuanxinClientError(
          "timeout",
          `daemon at ${this.base} accepted the request but did not answer within ${budget}ms (it may still be busy on an earlier command): ${msg}`,
        );
      }
      throw new HuanxinClientError(
        "unreachable",
        `daemon at ${this.base} unreachable (is the resident browser daemon running?): ${msg}`,
      );
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // The daemon accepted the request and sent headers, then the socket
      // reset/died mid-body. That is a transport failure with NO usable
      // payload — surface it typed (not a raw undici error) so callers keep
      // their .kind contract. We already know the daemon was reachable.
      const msg = e instanceof Error ? e.message : String(e);
      throw new HuanxinClientError("unreachable", `daemon ${path} dropped the connection mid-response: ${msg}`);
    }
    if (!res.ok) {
      throw new HuanxinClientError("http", `daemon ${path} returned HTTP ${res.status}: ${text.slice(0, 400)}`, res.status);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HuanxinClientError("bad_json", `daemon ${path} returned non-JSON: ${text.slice(0, 200)}`, res.status);
    }
  }
}
