/**
 * @fc/ledger (Layer 03) — Tier-0 WAL, CAS store, leases, watches, and the HACT
 * certificate DAG. Migrates experiments/durable-substrate e1..e7 and
 * docs/HACT_EVALUATION_REPORT.md (spec §3.3).
 */
import type { TurnItem, CasUri } from "@fc/protocol";

export interface WalEvent {
  seq: number;
  threadId: string;
  turn: number;
  item: TurnItem;
  writtenAtIso: string;
}

export interface LeasedResource {
  leaseId: string;
  holder: string;
  expiresAtIso: string;
}

export interface HactCertificate {
  certId: string;
  parentCertIds: string[];
  claim: string;
  evidenceRefs: CasUri[];
  /** Out-of-band nonce salt binding this certificate to one clean-room run (M5). */
  saltedNonce: string;
  signedAtIso: string;
}

export const WAL_SCHEMA_VERSION = 1;
