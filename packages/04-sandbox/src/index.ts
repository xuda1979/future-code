/**
 * @fc/sandbox (Layer 04) — Linux bwrap + seccomp (unix-block.bpf), macOS
 * Seatbelt, Remote Landlock, Host Vault Egress Proxy, and the Stage-0/1/2
 * Autonomy Gate (spec FIX-1/FIX-6). Execution container boundary only — no
 * tool policy lives here.
 */
import type { WorkspaceSnapshotManifest } from "@fc/protocol";

/** Read-only 0444 protected paths mounted into every disposable Hand. */
export const PROTECTED_RO_MOUNTS = [".git", ".future-code", ".agents", "verification"] as const;

export interface HandsReadyLatch {
  wait(timeoutMs: number): Promise<WorkspaceSnapshotManifest | null>;
  resolve(manifest: WorkspaceSnapshotManifest): void;
}

export interface StageVerdict {
  gate: "allow" | "deny";
  stage: 0 | 1 | 2;
  ruleId?: string;
  reason?: string;
}
