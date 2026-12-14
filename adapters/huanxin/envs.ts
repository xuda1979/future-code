/**
 * Huanxin (焕新 / aihuanxin.cn) environment registry.
 *
 * The environments (ASI1/ASI2/ASI3 …) are persistent "train-dev" compute
 * environments on the aihuanxin Kunlun platform. Each is fronted by a local
 * resident browser daemon (huanxin_browser_daemon.js, vendored in
 * quantum-gpt/browser-automation) that drives the platform's in-page xterm
 * shell and exposes it over authenticated-free loopback HTTP on 127.0.0.1.
 *
 * That loopback daemon is the integration boundary. The private platform
 * endpoints (login refresh, env start/stop, Jupyter ingress) stay INSIDE the
 * daemon; this adapter never talks to aihuanxin.cn directly. If those private
 * endpoints change, only the daemon changes — the MCP tools stay stable.
 *
 * Loopback ports mirror the daemon's ENV_PORTS table exactly.
 */

export type EnvName = "ASI1" | "ASI2" | "ASI3" | "ASI4" | "ASI5";

export interface EnvSpec {
  /** Stable human name used in all MCP tool arguments. */
  name: EnvName;
  /** aihuanxin train-dev environment id (dl-…); informational only. */
  envId: string;
  /** Loopback port the resident browser daemon listens on. */
  port: number;
  /**
   * CDP (Chrome DevTools Protocol) port of the daemon's authenticated Chrome.
   * The kernel fast path attaches here and runs Jupyter code from a DEDICATED
   * page, bypassing the daemon's xterm shell lock — so kernel execs stay fast
   * and stable even while a long shell/training command holds the daemon.
   */
  cdpPort: number;
}

/** Only these environments are exposed. Add here (and in the daemon's
 * ENV_PORTS) to expose more; everything else in the system fails closed. */
export const ENVS: Readonly<Record<EnvName, EnvSpec>> = Object.freeze({
  ASI1: { name: "ASI1", envId: "dl-9a5a098accce31c28cf4c6ca23391341", port: 20646, cdpPort: 9224 },
  ASI2: { name: "ASI2", envId: "dl-868c196fb82d3e0b8cfbbe826d8afd0a", port: 19004, cdpPort: 9225 },
  ASI3: { name: "ASI3", envId: "dl-03ad1ee234303368b369561774738489", port: 20653, cdpPort: 9226 },
  ASI4: { name: "ASI4", envId: "dl-ba7c3f38819d3779be9d2536f1028cc5", port: 20654, cdpPort: 9227 },
  ASI5: { name: "ASI5", envId: "dl-7554d845023239e182d896d176272433", port: 20655, cdpPort: 9228 },
});

export const ENV_NAMES: readonly EnvName[] = Object.freeze(
  Object.keys(ENVS) as EnvName[],
);

export function isEnvName(value: unknown): value is EnvName {
  return typeof value === "string" && Object.hasOwn(ENVS, value);
}

/** Resolve a validated env spec or throw a model-readable error. */
export function requireEnv(name: unknown): EnvSpec {
  if (!isEnvName(name)) {
    if (name === undefined || name === null || name === "") {
      throw new Error(
        `environment is required: pass env as one of ${ENV_NAMES.join(", ")}`,
      );
    }
    throw new Error(
      `unknown environment ${JSON.stringify(name)}; expected one of ${ENV_NAMES.join(", ")}`,
    );
  }
  return ENVS[name];
}

/** Loopback base URL for a daemon. Reserved for tests; always 127.0.0.1. */
export function loopbackBaseUrl(spec: EnvSpec, host = "127.0.0.1"): string {
  return `http://${host}:${spec.port}`;
}
