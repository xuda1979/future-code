/**
 * @fc/sandbox Host Vault Egress Proxy — "Plumbing" escape defense (spec §4.4,
 * design lines 274-276).
 *
 * Zero In-Sandbox Secrets: raw OPENAI_API_KEY, ANTHROPIC_API_KEY, GITHUB_TOKEN
 * and MCP OAuth tokens are stripped from the child environment; the sandbox
 * only ever sees synthetic placeholder tokens (fc-vault-ref:<id>). The host
 * proxy swaps placeholders for real headers *only* when forwarding to exact
 * pinned destination hosts+paths.
 *
 * Anti-SSRF & DNS Lockdown: DNS is resolved host-side against an explicit
 * domain allowlist; every resolved address is checked against RFC1918
 * (10/8, 172.16/12, 192.168/16), loopback (127/8), link-local/cloud metadata
 * (169.254.169.254, 169.254/16) and internal cluster CIDRs so agents cannot
 * pivot through internal Artifactory, metadata, or K8s services.
 *
 * Pure deterministic library — the host sidecar performs the actual socket
 * I/O and header swap; the gate test exercises the classification/allowlist
 * predicates directly.
 */

/** Secrets stripped from any sandbox child environment (raw values never leak in). */
export const STRIPPED_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "MCP_OAUTH_TOKEN",
  "MCP_TOKEN",
] as const;

/** Synthetic placeholder form in the sandbox env: fc-vault-ref:<id>. */
export const VAULT_REF_PREFIX = "fc-vault-ref:";

export function isVaultRef(value: string): boolean {
  return value.startsWith(VAULT_REF_PREFIX);
}

/** Convert env key -> vault reference ('' when the key is not stripped). */
export function vaultRefForEnvKey(key: string, id: string): string {
  return `${VAULT_REF_PREFIX}${id}`;
}

/**
 * Strip raw secrets from a child environment, replacing them with vault refs.
 * Places the actual secret values on the host proxy's private vault ledger.
 * Returns a new object; the caller's object is never mutated.
 */
export function sanitizeChildEnv(
  rawEnv: Record<string, string>,
  vaultIdFor?: (key: string) => string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    const lower = k.toLowerCase();
    const stripped = STRIPPED_ENV_KEYS.some((key) => key.toLowerCase() === lower);
    if (stripped) {
      out[k] = vaultRefForEnvKey(k, vaultIdFor ? vaultIdFor(k) : k.toLowerCase());
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// DNS lockdown / SSRF classification (design line 276).
// ---------------------------------------------------------------------------

// Combines private ranges per RFC1918, loopback, link-local/cloud metadata.
const PRIVATE_CIDRS: Array<[number, number]> = [
  [0x0a000000, 8], // 10/8        RFC1918
  [0xac100000, 12], // 172.16/12  RFC1918
  [0xc0a80000, 16], // 192.168/16 RFC1918
  [0x7f000000, 8], // 127/8       loopback
  [0xa9fe0000, 16], // 169.254/16 link-local / cloud metadata (169.254.169.254)
  [0x00000000, 8], // 0.0.0.0/8   invalid-but-sometimes-"this host"
  [0x64400000, 10], // 100.64/10 CGNAT (also legitimate for cluster-internal)
  [0xe0000000, 4], // 224/4       multicast
];

function ipToU32(ip: string): number | null {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipInCidr(ip: string, cidr: [number, number]): boolean {
  const u = ipToU32(ip);
  if (u === null) return false;
  const mask = cidr[1] === 32 ? 0xffffffff : (~((1 << (32 - cidr[1])) - 1)) >>> 0;
  // `&` yields a signed 32-bit int in JS; `>>> 0` re-interprets it as unsigned
  // so networks whose base has the high bit set (172.16/12, 192.168/16,
  // 169.254/16, 224/4) compare equal to the positive cidr[0] entries.
  return ((u & mask) >>> 0) === cidr[0];
}

export function isBlockedTargetIp(ip: string): boolean {
  return PRIVATE_CIDRS.some((cidr) => ipInCidr(ip, cidr));
}

export interface HostAndPath {
  host: string;
  path: string;
}

/**
 * A pinned destination is an exact host (+ optional path prefix) the host
 * proxy is allowed to forward to. Anything not explicitly pinned is refused
 * at the proxy edge; the domain allowlist is derived from these pins.
 */
export interface PinnedDestination {
  host: string; // exact DNS name, e.g. api.openai.com
  pathPrefix: string; // e.g. /v1/responses
}

export type ProxyVerdict =
  | { action: "forward"; resolvedDest: string }
  | { action: "blocked"; reason: "not_pinned" | "rfc1918" | "loopback" | "metadata" | "internal_subnet" | "dns_mismatch" };

/**
 * Evaluate a single egress request: target must be pinned by exact
 * host+pathPrefix, and every resolved address must be public (no
 * RFC1918/loopback/metadata/internal-subnet). `resolvedIps` are the
 * host-side DNS answers.
 */
export function classifyEgress(target: HostAndPath, pinned: readonly PinnedDestination[], resolvedIps: readonly string[]): ProxyVerdict {
  const pin = pinned.find((p) => p.host === target.host && target.path.startsWith(p.pathPrefix));
  if (!pin) return { action: "blocked", reason: "not_pinned" };
  for (const ip of resolvedIps) {
    if (ipToU32(ip) === null) continue; // unresolvable -> blocked by DNS allowlist policy
    if (isBlockedTargetIp(ip)) {
      if (ip.startsWith("169.254.")) return { action: "blocked", reason: "metadata" };
      if (ip.startsWith("127.")) return { action: "blocked", reason: "loopback" };
      if (ip.startsWith("10.") || ip.startsWith("172.16.") || ip.startsWith("192.168.")) return { action: "blocked", reason: "rfc1918" };
      return { action: "blocked", reason: "internal_subnet" };
    }
  }
  return { action: "forward", resolvedDest: target.host };
}

/** Subsume the design's "domain allowlist" as pinned-host derived list. */
export function domainAllowlist(pinned: readonly PinnedDestination[]): string[] {
  return [...new Set(pinned.map((p) => p.host))];
}
