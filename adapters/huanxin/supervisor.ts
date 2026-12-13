/**
 * Daemon supervisor for the Huanxin MCP adapter.
 *
 * The adapter speaks only to a resident browser daemon over 127.0.0.1 HTTP.
 * That daemon already self-heals its *page* (re-opens the xterm shell, beats
 * a heartbeat against the platform idle-disconnect). What it cannot do is
 * resurrect *itself*: if the daemon process dies (host reboot, OOM, crash) or
 * its SSO drifts to the Keycloak login page, nothing brings it back — and every
 * MCP tool then fails until the user manually relaunches.
 *
 * This supervisor closes that gap, on the MCP-server side, so `huanxin(...)`
 * "just works":
 *   1. ensureReady  — before an exec, verify /health; if the daemon is
 *      unreachable, start it (detached); if it is up but auth has drifted,
 *      log in; poll until ready-or-deadline.
 *   2. keepalive    — a low-frequency loop that re-ensures every env so an
 *      idle pool never rots between agent turns.
 *
 * Everything side-effecting is injected (health probe, daemon spawn, login,
 * sleep, clock) so the whole policy is unit-testable against fakes and the
 * real paths stay thin.
 */
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { DaemonHealth } from "./client.ts";
import type { EnvSpec } from "./envs.ts";
import { resolveNode } from "./node-resolve.ts";

export interface LoginOutcome {
  ok: boolean;
  detail?: string;
}

/** Injected effects. Production defaults are provided by `defaultSupervisorDeps`. */
export interface SupervisorDeps {
  /** GET /health. Reject when the daemon is unreachable. */
  health(spec: EnvSpec): Promise<DaemonHealth>;
  /** Start the resident daemon (detached). Best-effort; returns a label for logs. */
  spawnDaemon(spec: EnvSpec): Promise<string> | string;
  /** Re-authenticate the env (cookie seeding / captcha login). */
  login(spec: EnvSpec): Promise<LoginOutcome>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Optional structured logging sink (never stdout — this is an MCP server). */
  log?(msg: string): void;
}

export interface SupervisorOptions {
  deps: SupervisorDeps;
  /** Max time to wait for a freshly-spawned daemon to report ready. */
  bootDeadlineMs?: number;
  /** Poll interval while waiting for readiness. */
  pollMs?: number;
  /** Keepalive cadence; 0 disables the background loop. */
  keepaliveMs?: number;
  /** How many times to try login before giving up on an auth-drifted env. */
  maxLoginAttempts?: number;
  envs?: readonly EnvSpec[];
}

export type EnsureAction =
  | "ready"           // daemon already healthy
  | "started"         // daemon was down; we started it and it became ready
  | "relogged"        // daemon was up but auth-drifted; login recovered it
  | "started+relogged"
  | "unreachable"     // could not start / never became reachable
  | "auth_failed";    // reachable but login did not clear the drift

export interface EnsureResult {
  ok: boolean;
  action: EnsureAction;
  waitedMs: number;
  detail?: string;
}

function healthIsReady(h: DaemonHealth | null): boolean {
  return Boolean(h && h.ready && !h.authDriftDetected);
}

/**
 * Bring one environment to a ready, logged-in state (bounded). On an
 * unreachable daemon it spawns it and polls; on auth drift it logs in and
 * re-checks. Never throws — returns an actionable result the caller can map to
 * a model-readable error.
 */
export class DaemonSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly bootDeadlineMs: number;
  private readonly pollMs: number;
  private readonly keepaliveMs: number;
  private readonly maxLoginAttempts: number;
  private readonly envs: readonly EnvSpec[];
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveBusy = false;

  constructor(opts: SupervisorOptions) {
    this.deps = opts.deps;
    this.bootDeadlineMs = opts.bootDeadlineMs ?? 300_000;
    this.pollMs = opts.pollMs ?? 2_000;
    this.keepaliveMs = opts.keepaliveMs ?? 0;
    this.maxLoginAttempts = Math.max(1, opts.maxLoginAttempts ?? 2);
    this.envs = opts.envs ?? [];
  }

  private log(msg: string): void {
    this.deps.log?.(`[huanxin-supervisor] ${msg}`);
  }

  /** Probe health without throwing; `null` means unreachable. */
  async probe(spec: EnvSpec): Promise<DaemonHealth | null> {
    try {
      return await this.deps.health(spec);
    } catch {
      return null;
    }
  }

  /**
   * Try to clear auth drift by logging in, up to maxLoginAttempts. Returns the
   * final health (null if it became unreachable mid-way).
   */
  private async recoverAuth(spec: EnvSpec, h: DaemonHealth | null): Promise<{ h: DaemonHealth | null; relogged: boolean }> {
    let relogged = false;
    for (let attempt = 0; attempt < this.maxLoginAttempts; attempt += 1) {
      if (healthIsReady(h)) return { h, relogged };
      this.log(`${spec.name} auth drift (attempt ${attempt + 1}/${this.maxLoginAttempts}); logging in`);
      let outcome: LoginOutcome;
      try {
        outcome = await this.deps.login(spec);
      } catch (e) {
        outcome = { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
      if (outcome.ok) relogged = true;
      // Give the page a beat to settle post-login, then re-probe.
      await this.deps.sleep(Math.min(this.pollMs, 3_000));
      h = await this.probe(spec);
      if (healthIsReady(h)) return { h, relogged };
      if (!h) return { h: null, relogged }; // lost the daemon; caller restarts
    }
    return { h, relogged };
  }

  /** Ensure `spec` is reachable, ready and authenticated (bounded). */
  async ensureReady(spec: EnvSpec): Promise<EnsureResult> {
    const started = this.deps.now();
    let h = await this.probe(spec);
    let startedDaemon = false;

    if (!h) {
      this.log(`${spec.name} daemon unreachable; starting it`);
      try {
        const label = await this.deps.spawnDaemon(spec);
        if (label) this.log(`${spec.name} spawn: ${label}`);
        startedDaemon = true;
      } catch (e) {
        return {
          ok: false,
          action: "unreachable",
          waitedMs: this.deps.now() - started,
          detail: e instanceof Error ? e.message : String(e),
        };
      }
      const deadline = started + this.bootDeadlineMs;
      while (this.deps.now() < deadline) {
        await this.deps.sleep(this.pollMs);
        h = await this.probe(spec);
        if (h) break; // reachable; readiness/auth handled below
      }
      if (!h) {
        return {
          ok: false,
          action: "unreachable",
          waitedMs: this.deps.now() - started,
          detail: `daemon did not come up within ${this.bootDeadlineMs}ms`,
        };
      }
    }

    // A reachable-but-booting daemon (ready:false, authDriftDetected:false) is
    // not an auth problem. Wait for it to finish booting before touching login,
    // otherwise a spurious login (which can spawn a 180s browser) fires during
    // a normal cold boot. Only auth drift should short-circuit to recoverAuth.
    if (h && !h.ready && !h.authDriftDetected) {
      const bootDeadline = started + this.bootDeadlineMs;
      while (this.deps.now() < bootDeadline) {
        await this.deps.sleep(this.pollMs);
        h = await this.probe(spec);
        if (!h || h.ready || h.authDriftDetected) break; // settled or drifted
      }
    }

    const { h: after, relogged } = await this.recoverAuth(spec, h);
    h = after;
    const waitedMs = this.deps.now() - started;

    if (!h) {
      return { ok: false, action: "unreachable", waitedMs, detail: "daemon dropped during auth recovery" };
    }
    if (!healthIsReady(h)) {
      return {
        ok: false,
        action: "auth_failed",
        waitedMs,
        detail: h.startupError || h.healthSummary || "environment not ready after login",
      };
    }
    const action: EnsureAction = startedDaemon
      ? relogged ? "started+relogged" : "started"
      : relogged ? "relogged" : "ready";
    return { ok: true, action, waitedMs };
  }

  /** One keepalive pass over every registered env (best-effort, serial). */
  async keepaliveOnce(): Promise<void> {
    for (const spec of this.envs) {
      const r = await this.ensureReady(spec);
      if (r.action !== "ready") {
        this.log(`${spec.name} keepalive: ${r.action} (${r.ok ? "ok" : "fail"}) ${r.detail ?? ""}`.trim());
      }
    }
  }

  /** Start the background keepalive loop. Idempotent; no-op if keepaliveMs<=0. */
  startKeepalive(): void {
    if (this.keepaliveTimer || this.keepaliveMs <= 0 || this.envs.length === 0) return;
    const tick = () => {
      if (this.keepaliveBusy) return;
      this.keepaliveBusy = true;
      this.keepaliveOnce()
        .catch((e) => this.log(`keepalive cycle failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          this.keepaliveBusy = false;
        });
    };
    this.keepaliveTimer = setInterval(tick, this.keepaliveMs);
    this.keepaliveTimer.unref?.();
    // Prime immediately so a cold start is reconciled without waiting a full cycle.
    tick();
  }

  stop(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Production effect implementations.
// ---------------------------------------------------------------------------

const DEFAULT_DAEMON_SCRIPT = path.join(
  os.homedir(),
  "software/quantum-gpt/browser-automation/huanxin_browser_daemon.js",
);
const DEFAULT_AUTOLOGIN_SCRIPT = path.join(
  os.homedir(),
  "software/quantum-gpt/browser-automation/huanxin_auto_login.js",
);
const DEFAULT_SECRETS_FILE = path.join(os.homedir(), ".codex/secrets/huanxin.env");

/** Read dynamically so tests/operators can override per call. */
function authBrokerPort(): number {
  return Number(process.env.HUANXIN_AUTH_BROKER_PORT || 19090);
}

/** Default login username; overridable, never a secret. */
const DEFAULT_LOGIN_USER = process.env.HUANXIN_LOGIN_PHONE || "xuda1979";

/** Parse `export KEY=value` / `KEY=value` lines; ignores comments/blanks. */
export function parseSecretsFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function loadLoginCreds(): { user: string; password: string } | null {
  const file = process.env.HX_SECRETS_FILE || DEFAULT_SECRETS_FILE;
  let parsed: Record<string, string> = {};
  try {
    parsed = parseSecretsFile(readFileSync(file, "utf8"));
  } catch {}
  const user = parsed.HUANXIN_LOGIN_PHONE || DEFAULT_LOGIN_USER;
  const password = parsed.HUANXIN_LOGIN_PASSWORD || process.env.HUANXIN_LOGIN_PASSWORD || "";
  if (!user || !password) return null;
  return { user, password };
}

/** Seed cookies from the local auth-broker (fast, silent, no captcha). */
async function seedFromAuthBroker(): Promise<LoginOutcome> {
  try {
    const res = await fetch(`http://127.0.0.1:${authBrokerPort()}/cookies`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false, detail: `auth-broker /cookies HTTP ${res.status}` };
    const cookies = await res.json();
    const file = "/tmp/huanxin_ck_import.json";
    writeFileSync(file, JSON.stringify(cookies));
    return { ok: true, detail: `seeded ${Array.isArray(cookies) ? cookies.length : "?"} cookies from broker` };
  } catch (e) {
    return { ok: false, detail: `auth-broker unreachable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Run the repo auto-login (captcha-capable) as a bounded child process. */
async function runAutoLogin(spec: EnvSpec): Promise<LoginOutcome> {
  const creds = loadLoginCreds();
  if (!creds) return { ok: false, detail: "no HUANXIN_LOGIN_PASSWORD in secrets/env" };
  const script = process.env.HX_AUTOLOGIN_SCRIPT || DEFAULT_AUTOLOGIN_SCRIPT;
  if (!existsSync(script)) return { ok: false, detail: `auto-login script missing: ${script}` };
  const url =
    process.env.HUANXIN_TRAIN_DEV_URL ||
    `https://aihuanxin.cn/kunlun/kl-web?poolId=6&projectId=21b4208dde424e96b159362ef49c9c96#/train-dev/environment/${spec.envId}?name=${spec.name}`;
  return await new Promise<LoginOutcome>((resolve) => {
    const child = spawn(resolveNode(), [script, "--url", url], {
      env: {
        ...process.env,
        HUANXIN_LOGIN_PHONE: creds.user,
        HUANXIN_LOGIN_PASSWORD: creds.password,
        HUANXIN_HEADLESS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", () => {});
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ ok: false, detail: "auto-login timed out" });
    }, 180_000);
    timer.unref?.();
    child.on("exit", (code) => {
      clearTimeout(timer);
      let ok = code === 0;
      try {
        const parsed = JSON.parse(out.slice(out.indexOf("{")));
        ok = ok && parsed.ok === true;
      } catch {}
      resolve({ ok, detail: ok ? "auto-login ok" : `auto-login exit ${code}` });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, detail: e.message });
    });
  });
}

/**
 * Production deps. Login tries the fast, silent auth-broker cookie seed first;
 * if that is unavailable it falls back to the captcha-capable auto-login script.
 */
export function defaultSupervisorDeps(health: (spec: EnvSpec) => Promise<DaemonHealth>): SupervisorDeps {
  return {
    health,
    spawnDaemon(spec) {
      const script = process.env.HX_DAEMON_SCRIPT || DEFAULT_DAEMON_SCRIPT;
      if (!existsSync(script)) throw new Error(`daemon script missing: ${script}`);
      const repo = path.dirname(path.dirname(script));
      const logPath = `/tmp/huanxin-daemon-${spec.name}.log`;
      const out = openSync(logPath, "a");
      // Use the SAME persistent per-env profile dir the healthy daemons use
      // (browser-automation/profile-env/<name>), which holds the OAuth2-proxy
      // cookie so the env is already authenticated. Spawning with a throwaway
      // temp profile (HUANXIN_PROFILE_COPY_NAME) boots an UNAUTHENTICATED
      // Chrome — the xterm shell never binds a live session and every command
      // hangs. The base profile lives under the daemon repo's parent, so its
      // sibling `profile-env` is derived from the script path, not cwd.
      const baseProfileDir = process.env.HUANXIN_BASE_PROFILE_DIR
        || path.join(repo, "profile");
      const envProfileDir = process.env.HUANXIN_PROFILE_DIR
        || path.join(path.dirname(baseProfileDir), "profile-env", spec.name);
      const child = spawn(resolveNode(), [script, spec.name, "--port", String(spec.port)], {
        cwd: repo,
        detached: true,
        stdio: ["ignore", out, out],
        env: {
          ...process.env,
          HUANXIN_HEADLESS: "1",
          HUANXIN_PROFILE_DIR: envProfileDir,
          // Pin this env's Chrome CDP port. huanxin_browser_launch.js defaults
          // --remote-debugging-port to 9224 when unset; without an explicit
          // per-env port, every supervisor-spawned daemon tries to bind 9224,
          // collides with whichever env already owns it (e.g. ASI1), and wedges
          // forever in launchPersistentContext (never reaches server.listen →
          // env shows "unreachable"). Each spec already carries a stable cdpPort.
          HUANXIN_CDP_PORT: String(spec.cdpPort),
        },
      });
      child.unref();
      return `pid ${child.pid} profile ${envProfileDir} log ${logPath}`;
    },
    async login(spec: EnvSpec) {
      const broker = await seedFromAuthBroker();
      if (broker.ok) {
        // Cookies are on disk; the daemon's next shell open seeds them. Give the
        // caller's re-probe a chance to see the restored session.
        return broker;
      }
      return await runAutoLogin(spec);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log: (msg) => process.stderr.write(msg + "\n"),
  };
}
