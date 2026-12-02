/**
 * @fc/sandbox (Layer 04) — Linux bwrap + seccomp (unix-block.bpf), macOS
 * Seatbelt, Remote Landlock, Host Vault Egress Proxy, and the Stage-0/1/2
 * Autonomy Gate (spec FIX-1/FIX-6). Execution container boundary only — no
 * tool policy lives here.
 */
import { invariant } from "@fc/ledger";
import type { WorkspaceSnapshotManifest } from "@fc/protocol";

/** Read-only 0444 protected paths mounted into every disposable Hand. */
export const PROTECTED_RO_MOUNTS = [".git", ".future-code", ".agents", "verification"] as const;

/**
 * Ready-gate for Track B (Hands) provisioning under FIX-4. Turn-1 inference
 * (Track A) streams immediately against the initial manifest while every
 * tool call awaits this latch; if Hands resolves a *different* manifest,
 * mutating calls abort (workspace_mismatch=true) until the model re-reads.
 *
 * Deferred: a resolved latch cannot be re-armed; waiting on a resolved latch
 * returns immediately with the resolved manifest, so late waiters never hang.
 */
export class SandboxHandsReadyLatch implements HandsReadyLatch {
  private resolved: WorkspaceSnapshotManifest | null = null;
  private readonly waiters: Array<(m: WorkspaceSnapshotManifest | null) => void> = [];

  /** Resolve with the actual manifest once Hands has provisioned. */
  resolve(manifest: WorkspaceSnapshotManifest): void {
    invariant(manifest !== null && typeof manifest === "object", "invalid resolved manifest");
    if (this.resolved !== null) return; // latches fire once
    this.resolved = manifest;
    for (const settle of this.waiters.splice(0)) settle(manifest);
  }

  /**
   * Wait for Hands readiness. Returns the resolved manifest, or null if
   * provisioning exceeds `timeoutMs` (callers must treat null as not-ready:
   * speculative tool calls are held, never executed).
   */
  wait(timeoutMs: number): Promise<WorkspaceSnapshotManifest | null> {
    invariant(timeoutMs >= 0, "negative latch timeout");
    if (this.resolved !== null) return Promise.resolve(this.resolved);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(settle);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      const settle = (m: WorkspaceSnapshotManifest | null): void => {
        clearTimeout(timer);
        resolve(m);
      };
      this.waiters.push(settle);
    });
  }

  /** True once Hands has resolved (zero-wait probe for diagnostics). */
  get isResolved(): boolean {
    return this.resolved !== null;
  }
}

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
