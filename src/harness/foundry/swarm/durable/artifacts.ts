/** Durable artifact ledger: what was created, where it lives, and which turn
 * created it — surviving transcript compaction.
 *
 * Gap: "dozens of 'context trimmed' notices; lost track of created docs" —
 * the only record of an artifact's origin was the session transcript. When
 * the transcript compacts, the origin turns vanish; finding "which turn
 * created findings.md" means scanning JSONL that no longer contains the
 * answer. This ledger records artifacts at creation time into the StateStore
 * (torn-write tolerant, O(1) key lookup), so provenance survives compaction.
 *
 * The ledger records; it does not read, validate, or manage the artifacts. */
import { invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";

export const LEDGER_SCHEMA = 1;
const MAX_ARTIFACTS = 10_000;
const MAX_PATH = 512;
const MAX_SUMMARY = 2048;

export interface ArtifactRecord {
  schema: 1;
  /** Caller-unique artifact identity (usually its path). */
  id: string;
  /** Where the artifact lives (path, URI); caller's namespace. */
  path: string;
  /** One-line human summary of what it is. */
  summary: string;
  /** Session/turn provenance for later inspection. */
  origin: { session: string; turn: number };
  /** Artifacts may supersede an earlier version of the same id. */
  supersedes?: string;
  createdAt: string;
}

/** Validate an artifact record's invariants. */
export function validateArtifact(artifact: ArtifactRecord): void {
  invariant(artifact !== null && typeof artifact === "object", "invalid artifact");
  invariant(artifact.schema === 1, "artifact schema must be 1");
  invariant(typeof artifact.id === "string" && artifact.id.length > 0 && artifact.id.length <= MAX_PATH
    && !artifact.id.includes("\0"), "invalid artifact id");
  invariant(typeof artifact.path === "string" && artifact.path.length > 0
    && artifact.path.length <= MAX_PATH && !artifact.path.includes("\0"), "invalid artifact path");
  invariant(typeof artifact.summary === "string" && artifact.summary.length <= MAX_SUMMARY,
    "invalid artifact summary");
  invariant(artifact.origin !== null && typeof artifact.origin === "object", "invalid artifact origin");
  invariant(typeof artifact.origin.session === "string" && artifact.origin.session.length > 0
    && artifact.origin.session.length <= 128, "invalid origin session");
  invariant(Number.isSafeInteger(artifact.origin.turn) && artifact.origin.turn >= 0, "invalid origin turn");
  invariant(typeof artifact.createdAt === "string" && !Number.isNaN(Date.parse(artifact.createdAt)),
    "invalid creation time");
  if (artifact.supersedes !== undefined) {
    invariant(typeof artifact.supersedes === "string" && artifact.supersedes.length > 0
      && artifact.supersedes.length <= MAX_PATH, "invalid supersedes id");
  }
}

/** Append-only artifact ledger over the StateStore. */
export class ArtifactLedger {
  private readonly store: StateStore;

  constructor(directory: string) {
    invariant(typeof directory === "string" && directory.length > 0, "invalid ledger directory");
    this.store = new StateStore(directory, "artifacts");
    invariant(this.store.size() <= MAX_ARTIFACTS, "ledger exceeds artifact bound");
  }

  /** Record an artifact at creation time. Recording the same id again
   * supersedes the prior version: the prior record moves to a version key
   * (provenance is kept), the new record becomes the latest. */
  record(artifact: ArtifactRecord): ArtifactRecord {
    validateArtifact(artifact);
    const previous = this.get(artifact.id);
    let version = 0;
    if (previous !== undefined) {
      const counter = this.store.get(`version.${artifact.id}.count`) as number | undefined;
      version = (typeof counter === "number" ? counter : 0) + 1;
      this.store.put(`version.${artifact.id}.${version}`, previous);
    }
    const record: ArtifactRecord = previous === undefined ? artifact
      : { ...artifact, supersedes: previous.id };
    validateArtifact(record);
    invariant(this.store.size() <= MAX_ARTIFACTS * 4, "ledger exceeds artifact bound");
    this.store.put(`version.${artifact.id}.count`, version);
    this.store.put(`artifact.${artifact.id}`, record);
    return record;
  }

  /** O(1) lookup by id — survives transcript compaction entirely. */
  get(id: string): ArtifactRecord | undefined {
    const value = this.store.get(`artifact.${id}`);
    if (value === undefined) return undefined;
    const artifact = value as ArtifactRecord;
    validateArtifact(artifact);
    return artifact;
  }

  /** All recorded artifacts, oldest first (latest versions only). */
  all(): ArtifactRecord[] {
    return this.store.all()
      .filter(r => r.key.startsWith("artifact."))
      .map(r => r.value as ArtifactRecord)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1));
  }

  /** Full provenance chain: newest first, back through superseded versions. */
  history(id: string): ArtifactRecord[] {
    const chain: ArtifactRecord[] = [];
    const latest = this.get(id);
    if (latest === undefined) return chain;
    chain.push(latest);
    const count = this.store.get(`version.${id}.count`) as number | undefined;
    const versions = typeof count === "number" ? count : 0;
    for (let v = versions; v >= 1; v--) {
      const record = this.store.get(`version.${id}.${v}`) as ArtifactRecord | undefined;
      if (record === undefined) break;
      chain.push(record);
    }
    return chain;
  }

  /** Artifacts whose origin is a given session (e.g. "what did this session
   * create?" after compaction removed the transcript). */
  bySession(session: string): ArtifactRecord[] {
    invariant(typeof session === "string" && session.length > 0 && session.length <= 128,
      "invalid session filter");
    return this.all().filter(a => a.origin.session === session);
  }

  /** Number of distinct artifact ids (latest versions). */
  size(): number { return this.all().length; }
}
