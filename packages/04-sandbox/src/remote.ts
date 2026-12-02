/**
 * @fc/sandbox Remote Cluster Capability Negotiator (spec §4.4, design line 273).
 *
 * Probes a remote SSH worker on connect and selects a containment tier:
 *   Tier A — bwrap + seccomp (user namespaces / unprivileged sandboxing available).
 *   Tier B — Landlock ABI v3+ + seccomp + prctl(PR_SET_NO_NEW_PRIVS) (unprivileged
 *            user namespaces disabled on enterprise GPU/NPU kernels).
 *   Tier C — dedicated ephemeral container / Slurm-K8s job pod, verifier
 *            artifacts stored on a separate host.
 *
 * Refuses silent fallback to unsandboxed host execution unless
 * allow_unsandboxed_remote = true is explicitly granted by an admin policy
 * (signed): every tier resolution MUST end in an explicit contained tier or a
 * hard refusal with a signed-policy escape hatch — never silent.
 */
export type RemoteTier = "A" | "B" | "C" | "none";

export interface RemoteCapabilityProbe {
  /** bwrap present and functional (unprivileged user namespaces work). */
  bwrap: boolean;
  /** Landlock ABI version detected at /sys/kernel/security/landlock (0 = absent). */
  landlockAbi: number;
  /** prctl(PR_SET_NO_NEW_PRIVS) usable — decouples gaining privileges. */
  noNewPrivs: boolean;
  /** seccomp filter installation supported (SECCOMP_SET_MODE_FILTER). */
  seccomp: boolean;
  /** A container/pod orchestrator is reachable (e.g. slurm, k8s, docker). */
  ephemeralContainer: boolean;
  /** Verifier artifacts can be stored on a host separate from the worker. */
  separateArtifactsHost: boolean;
}

export interface RemoteTierOptions {
  adminAllowUnsandboxedRemote?: boolean; // signed by admin policy
}

export type RemoteTierVerdict =
  | { tier: "A" }
  | { tier: "B" }
  | { tier: "C" }
  | { tier: "none"; reason: string; allowedUnsandboxed?: boolean };

/**
 * Deterministic tier selection per design line 273. Pure function — the probe
 * values are captured by an executor at connect time; the gate test feeds it
 * synthetic capability matrices.
 */
export function selectRemoteTier(probe: RemoteCapabilityProbe, opts?: RemoteTierOptions): RemoteTierVerdict {
  // Safety requirement: verifier artifacts on a separate host is mandatory
  // for the ephemeral-container tier (design: "with verifier artifacts stored
  // on a separate host").
  if (probe.bwrap && probe.seccomp) {
    return { tier: "A" };
  }
  if (probe.landlockAbi >= 3 && probe.seccomp && probe.noNewPrivs) {
    return { tier: "B" };
  }
  if (probe.ephemeralContainer && probe.separateArtifactsHost) {
    return { tier: "C" };
  }
  // Refuse silent fallback to unsandboxed host execution. The escape hatch
  // requires an explicit admin-policy grant (allow_unsandboxed_remote=true).
  if (opts?.adminAllowUnsandboxedRemote === true) {
    return { tier: "none", reason: "admin allow_unsandboxed_remote=true", allowedUnsandboxed: true };
  }
  return { tier: "none", reason: "no contained tier available; unsandboxed fallback refused" };
}
