/**
 * @fc/sandbox macOS Seatbelt profile generator (spec §4.4, design lines 270-271).
 *
 * Emits an XML sandbox-exec(1) profile for Hands running on macOS. The profile:
 *   - Allows standard system/toolchain reads (/System, /usr, /Library,
 *     Homebrew /opt/homebrew and Nix /nix store paths).
 *   - Restricts file-write* to <workspace> and /tmp/fc-* only, then denies
 *     write* on the protected 0444 subpaths (<workspace>/.git,
 *     <workspace>/.future-code, <workspace>/verification) and (defense in
 *     depth) <workspace>/.agents, mirroring PROTECTED_RO_MOUNTS on Linux.
 *   - Denies reads to ~/.aws, ~/.ssh, ~/.config/gcloud (credential exfil).
 *   - Restricts network-outbound exclusively to localhost:<vault_proxy_port>.
 *
 * Pure deterministic builder — the profile is handed to sandbox-exec at
 * runtime; the gate test asserts on the generated profile text.
 */
import { join } from "node:path";

/** Read-only protected subpaths inside the workspace (shared with linux.ts spirit). */
export const SEATBELT_PROTECTED = [".git", ".future-code", ".agents", "verification"] as const;

/** Default localhost port of the host vault egress proxy (see vault-proxy.ts). */
export const DEFAULT_VAULT_PROXY_PORT = 3128;

export interface SeatbeltProfileOptions {
  workspace: string;
  home: string; // e.g. /Users/me — used to compute deny-read paths for ~/.aws etc.
  vaultProxyPort?: number; // only network-outbound destination port
  protectedPaths?: readonly string[]; // default SEATBELT_PROTECTED
}

const XML_ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => XML_ESC[c]);
}

export function buildSeatbeltProfile(opts: SeatbeltProfileOptions): string {
  const { workspace, home, vaultProxyPort = DEFAULT_VAULT_PROXY_PORT } = opts;
  const w = esc(workspace);
  const h = esc(home);
  const protectedPaths = (opts.protectedPaths ?? SEATBELT_PROTECTED).map(esc);

  const denyRead = (p: string): string =>
    `  <deny file-read*>\n    <simple>${p}</simple>\n  </deny>`;

  const rows: string[] = [];
  rows.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  rows.push(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`);
  rows.push(`<plist version="1.0">`);
  rows.push(`<dict>`);
  rows.push(`  <key>version</key><integer>1</integer>`);

  // System/toolchain reads.
  rows.push(`  <key>allow-read</key>`);
  rows.push(`  <dict>`);
  rows.push(`    <key>system</key><true/>`);
  rows.push(`    <key>usr</key><true/>`);
  rows.push(`    <key>library</key><true/>`);
  rows.push(`    <key>file-read-data</key><true/>`);
  rows.push(`  </dict>`);

  // Homebrew / Nix store reads.
  rows.push(`  <key>allow</key>`);
  rows.push(`  <dict>`);
  rows.push(`    <key>file-read-data</key><true/>`);
  rows.push(`  </dict>`);
  rows.push(`  <key>allow file-read*</key>`);
  rows.push(`  <array>`);
  rows.push(`    <string>/opt/homebrew</string>`);
  rows.push(`    <string>/usr/local</string>`);
  rows.push(`    <string>/nix/store</string>`);
  rows.push(`  </array>`);

  // Write access: workspace + /tmp/fc-* only.
  rows.push(`  <key>allow file-write*</key>`);
  rows.push(`  <array>`);
  rows.push(`    <string>${w}</string>`);
  rows.push(`    <string>/tmp/fc-*</string>`);
  rows.push(`  </array>`);

  // Protected 0444 subpaths: deny ALL write* (subpath semantics).
  rows.push(`  <key>deny file-write*</key>`);
  rows.push(`  <dict>`);
  const subKeys: string[] = [];
  for (const p of protectedPaths) {
    subKeys.push(`      <subpath>${join(w, p)}</subpath>`);
  }
  rows.push(`    <key>subpath</key>`);
  rows.push(`    <array>`);
  rows.push(...subKeys);
  rows.push(`    </array>`);
  rows.push(`  </dict>`);

  // Credential/sensitive reads.
  rows.push(denyRead(join(h, ".aws")));
  rows.push(denyRead(join(h, ".ssh")));
  rows.push(denyRead(join(h, ".config", "gcloud")));

  // Network: outbound only to the loopback vault proxy port.
  rows.push(`  <key>deny network-outbound</key>`);
  rows.push(`  <dict>`);
  rows.push(`    <key>unix-socket</key><true/>`);
  rows.push(`  </dict>`);
  rows.push(`  <key>allow network-outbound</key>`);
  rows.push(`  <array>`);
  rows.push(`    <dict>`);
  rows.push(`      <key>local</key><true/>`);
  rows.push(`      <key>remote-port</key><integer>${vaultProxyPort}</integer>`);
  rows.push(`    </dict>`);
  rows.push(`  </array>`);

  rows.push(`</dict>`);
  rows.push(`</plist>`);
  return rows.join("\n");
}
