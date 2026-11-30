/** Verified, atomic file/command transfer primitives.
 *
 * Gap: deploys and config pushes silently corrupted payloads (315000 vs
 * 315205 bytes) until users hand-rolled gzip + per-chunk sha checks. This
 * module makes the check the default: writes are atomic (temp + rename),
 * chunked with per-chunk checksums, and verified end-to-end so a torn or
 * corrupted transfer fails loudly instead of corrupting a trainer silently.
 *
 * Domain-free: bytes are bytes. No network beyond writing local files;
 * remote targets are represented as local paths supplied by the caller. */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, openSync, closeSync, readSync, writeSync, statSync, existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_CHUNK_BYTES = 1024 * 1024;

export interface ChunkManifest {
  schema: 1;
  totalBytes: number;
  chunkBytes: number[];
  /** sha256 of each chunk, in order. */
  chunkHashes: string[];
  /** sha256 of the entire payload. */
  contentHash: string;
}

export interface TransferReceipt {
  bytesWritten: number;
  contentHash: string;
  manifest: ChunkManifest;
  /** Wall time for the transfer, in milliseconds. */
  durationMs: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Encode a payload into fixed-size checksummed chunks. Pure: no I/O. */
export function chunkPayload(payload: Uint8Array, chunkSize = 64 * 1024): ChunkManifest {
  if (!(Number.isSafeInteger(chunkSize) && chunkSize > 0 && chunkSize <= MAX_CHUNK_BYTES)) {
    throw new Error("invalid chunk size");
  }
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < payload.length || chunks.length === 0; offset += chunkSize) {
    chunks.push(payload.subarray(offset, offset + chunkSize));
  }
  return {
    schema: 1,
    totalBytes: payload.length,
    chunkBytes: chunks.map(c => c.byteLength),
    chunkHashes: chunks.map(sha256Hex),
    contentHash: sha256Hex(payload),
  };
}

/** Verify a payload against a manifest: every chunk hash and the whole-payload
 * hash must match. Returns a list of violations (empty = clean). */
export function verifyChunks(payload: Uint8Array, manifest: ChunkManifest): string[] {
  const violations: string[] = [];
  if (manifest.schema !== 1) violations.push("unsupported manifest schema");
  if (payload.length !== manifest.totalBytes) {
    violations.push(`length divergence: got ${payload.length} bytes, manifest says ${manifest.totalBytes}`);
  }
  let offset = 0;
  for (let i = 0; i < manifest.chunkHashes.length; i++) {
    const expected = manifest.chunkBytes[i];
    if (expected === undefined) { violations.push(`chunk ${i}: missing size`); break; }
    const slice = payload.subarray(offset, offset + expected);
    if (slice.byteLength !== expected) {
      violations.push(`chunk ${i}: truncated (got ${slice.byteLength}, want ${expected})`);
      break;
    }
    const actual = sha256Hex(slice);
    if (actual !== manifest.chunkHashes[i]) violations.push(`chunk ${i}: hash mismatch`);
    offset += expected;
  }
  if (offset !== manifest.totalBytes || offset !== payload.length) {
    if (!violations.some(v => v.startsWith("length divergence") || v.includes("truncated") || v.includes("missing size"))) {
      violations.push("chunk sizes do not sum to payload length");
    }
  }
  if (sha256Hex(payload) !== manifest.contentHash) violations.push("content hash mismatch");
  return violations;
}

/** Byte-for-byte comparison of two payloads; returns the first divergence
 * offset or -1 when identical. Useful for diagnosing a failed verify. */
export function firstDivergence(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** Write a payload to disk atomically with an end-to-end receipt:
 * temp file + rename, then read-back verification against the manifest.
 * `onProgress` receives (bytesWritten, totalBytes) per chunk. */
export function verifiedWrite(payload: Uint8Array, destination: string, options: {
  chunkSize?: number;
  onProgress?: (bytesWritten: number, totalBytes: number) => void;
} = {}): TransferReceipt {
  const manifest = chunkPayload(payload, options.chunkSize);
  const started = Date.now();
  mkdirSync(dirname(destination), { recursive: true });
  const temp = join(dirname(destination), `.${basenameOf(destination)}.${process.pid}.tmp`);
  // Single-process, single-queue: an unbounded stream would violate the
  // backpressure rule, so we write synchronously and durably per chunk.
  const fd = openSync(temp, "w");
  try {
    let offset = 0;
    for (let i = 0; i < manifest.chunkBytes.length; i++) {
      const size = manifest.chunkBytes[i]!;
      writeSync(fd, payload, offset, size);
      offset += size;
      options.onProgress?.(offset, manifest.totalBytes);
    }
  } finally {
    closeSync(fd);
  }
  const written = readAll(temp);
  const violations = verifyChunks(written, manifest);
  if (violations.length > 0) {
    unlinkSync(temp);
    throw new Error(`verified write failed: ${violations.join("; ")}`);
  }
  renameSync(temp, destination);
  return {
    bytesWritten: manifest.totalBytes,
    contentHash: manifest.contentHash,
    manifest,
    durationMs: Date.now() - started,
  };
}

/** Read a file back and verify it against a manifest produced by
 * `chunkPayload`. Returns violations (empty = clean). */
export function verifyFile(path: string, manifest: ChunkManifest): string[] {
  if (!existsSync(path)) return [`no file at ${path}`];
  const payload = readAll(path);
  return verifyChunks(payload, manifest);
}

function readAll(path: string): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function basenameOf(path: string): string {
  const base = path.split("/").filter(Boolean).pop();
  if (base === undefined || base.length === 0) throw new Error("invalid destination path");
  return base;
}
