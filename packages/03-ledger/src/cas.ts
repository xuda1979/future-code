/**
 * Content-addressed storage (migrated per spec §3.3, Tier-0): every blob is
 * addressed by its sha256, verified end-to-end on write (transfer.verifiedWrite)
 * and checked on read. `cas:<scheme>:<sha256>` URIs from @fc/protocol are the
 * canonical handle; tools spill payloads > 16 KB here and reference them by
 * CasUri from the WAL (spec §4.2).
 *
 * Storage layout: <directory>/<sha256[0..2]>/<sha256> plus
 * <directory>/manifest.jsonl mapping CasUri -> manifest for stream verification.
 * Domain-free: no knowledge of turns, tools, or models.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CasUri } from "@fc/protocol";
import { invariant, StateStore } from "./stateStore.ts";
import { verifyChunks, verifiedWrite, type ChunkManifest } from "./transfer.ts";

export const CAS_SCHEMA = 1;
/** Blobs below this size live inline in the WAL; CAS is for the spillover. */
export const CAS_SPILLOVER_BYTES = 16 * 1024;

export interface CasRecord {
  schema: 1;
  uri: CasUri;
  sha256: string;
  size: number;
  /** Explicit scheme, defaulting to "blob". */
  scheme: string;
  storedAtIso: string;
  manifest?: ChunkManifest;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function uriFor(sha256: string, scheme = "blob"): CasUri {
  return `cas:${scheme}:${sha256}` as CasUri;
}

/** True when the URI shape matches cas:<scheme>:<64 hex>. */
export function isCasUri(value: string): value is CasUri {
  return /^cas:[A-Za-z0-9_.-]+:[0-9a-f]{64}$/.test(value);
}

export class CasStore {
  private readonly directory: string;
  private readonly index: StateStore;

  constructor(directory: string) {
    invariant(typeof directory === "string" && directory.length > 0, "invalid CAS directory");
    this.directory = directory;
    this.index = new StateStore(directory, "cas-index");
  }

  /** Store bytes, returning the canonical CasUri. Content-addressed: storing
   * identical bytes twice returns the same URI and is a no-op write. */
  put(payload: Uint8Array, scheme = "blob"): CasRecord {
    invariant(payload instanceof Uint8Array, "invalid CAS payload");
    const sha256 = sha256Hex(payload);
    const uri = uriFor(sha256, scheme);
    const existing = this.index.get(uri) as CasRecord | undefined;
    if (existing !== undefined) return existing;
    const path = this.blobPath(sha256);
    invariant(!existsSync(path) || (readFileSync(path).byteLength === payload.byteLength), "CAS hash collision");
    if (!existsSync(path)) {
      verifiedWrite(payload, path);
    }
    const record: CasRecord = {
      schema: 1,
      uri,
      sha256,
      size: payload.byteLength,
      scheme,
      storedAtIso: new Date().toISOString(),
      manifest: undefined,
    };
    this.index.put(uri, record);
    return record;
  }

  /** Look up a URI's record without reading blob bytes. */
  get(uri: string): CasRecord | undefined {
    invariant(isCasUri(uri), "invalid CAS URI");
    return this.index.get(uri) as CasRecord | undefined;
  }

  /** Read a blob back, verifying its content hash. Throws on mismatch or
   * missing bytes, so a corrupted CAS entry fails loudly. */
  read(uri: string): Uint8Array {
    const record = this.get(uri);
    invariant(record !== undefined, `unknown CAS URI: ${uri}`);
    const path = this.blobPath(record.sha256);
    invariant(existsSync(path), `CAS blob missing on disk: ${uri}`);
    const payload = readFileSync(path);
    const actual = sha256Hex(payload);
    invariant(actual === record.sha256, `CAS content hash mismatch for ${uri}`);
    return payload;
  }

  /** Read a blob and verify it against a registered chunk manifest. */
  verify(uri: string): string[] {
    const record = this.get(uri);
    if (record === undefined) return [`unknown CAS URI: ${uri}`];
    const path = this.blobPath(record.sha256);
    if (!existsSync(path)) return [`CAS blob missing on disk: ${uri}`];
    const payload = readFileSync(path);
    const violations: string[] = [];
    if (sha256Hex(payload) !== record.sha256) violations.push("content hash mismatch");
    if (record.manifest !== undefined) violations.push(...verifyChunks(payload, record.manifest));
    return violations;
  }

  /** Total bytes of live blobs (for spillover budgeting). */
  size(): number {
    return this.index.prefix("cas:").reduce((sum, r) => sum + (r.value as CasRecord).size, 0);
  }

  private blobPath(sha256: string): string {
    const shard = sha256.slice(0, 2);
    return join(this.directory, shard, sha256);
  }
}
