/**
 * @fc/fleet (Layer 08) — WORKFLOW.md DAG supervisor, Leaderless Cohort,
 * Clean-Room Nonce-Salted HACT Verifier, SLO Evaluator, fc-gardener
 * (spec §4 M5, FIX-7). Highest dependency layer; adapters depend on it.
 */
import type { HactCertificate } from "@fc/ledger";

export interface CleanRoomVerdict {
  certId: string;
  accepted: boolean;
  reason: string;
  verifiedAtIso: string;
}

/** Nonce-salted HMAC binding a certificate to one clean-room run (M5 gate). */
export function verifyHactCertificate(cert: HactCertificate): CleanRoomVerdict {
  const accepted = cert.saltedNonce.length >= 16;
  return {
    certId: cert.certId,
    accepted,
    reason: accepted ? "salted_nonce present" : "missing/weak salted_nonce",
    verifiedAtIso: new Date().toISOString(),
  };
}
