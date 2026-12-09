/**
 * Resolve a real node binary for spawning adapter child processes.
 *
 * This adapter spawns kernel workers, daemons and auto-login scripts as node
 * children. bun's CDP WebSocket client and child-process paths are unreliable
 * here (verified 2026-12-07) — the resolver MUST return a real node binary, not
 * process.execPath, whenever the MCP server itself runs under bun (run-mcp.sh
 * execs bun). On nvm-only Linux hosts, .local/share/fnm/node-versions does not
 * exist, so an nvm scan is required before the execPath fallback; otherwise the
 * intended node-only child ends up under bun → CDP connect timeout → circuit
 * breaker trip → every call silently degrades to the ~27s serialized shell.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/** [major, minor, patch] for a version directory like "v22.16.0"; [0,0,0] if unparseable. */
function versionKey(dir: string): [number, number, number] {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(dir);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

/**
 * Scan a node-version-manager root for the highest usable node binary.
 * `binLayout` is how the layout nests: fnm keeps "installation" between the
 * version dir and bin, nvm does not. Returns null when the root is missing.
 */
function highestNode(root: string, hasInstallDir: boolean): string | null {
  let versions: string[];
  try {
    versions = readdirSync(root);
  } catch {
    return null;
  }
  // Numeric descending: lexicographic sort would rank v9.x above v10.x.
  versions.sort((a, b) => {
    const ka = versionKey(a);
    const kb = versionKey(b);
    for (let i = 0; i < 3; i++) {
      if (ka[i] !== kb[i]) return kb[i] - ka[i];
    }
    return 0;
  });
  for (const v of versions) {
    const p = hasInstallDir
      ? path.join(root, v, "installation/bin/node")
      : path.join(root, v, "bin/node");
    if (existsSync(p)) return p;
  }
  return null;
}

export function resolveNode(): string {
  const explicit = process.env.HX_NODE;
  if (explicit && existsSync(explicit)) return explicit;
  const home = process.env.HOME ?? "";
  const fnm = highestNode(path.join(home, ".local/share/fnm/node-versions"), true);
  if (fnm) return fnm;
  const nvm = highestNode(path.join(home, ".nvm/versions/node"), false);
  if (nvm) return nvm;
  return process.execPath;
}
