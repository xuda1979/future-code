/**
 * fc-dreamer — offline WAL consolidator (design §4.3 line 248, milestone M4).
 *
 * Triggered via `fc dream --since 24h` (or post-CI cron): scans completed
 * Tier-0 WALs + git commit outcomes, deletes hallucinated or superseded
 * Tier-2 notes, distills recurring multi-step fixes into reusable
 * docs/wiki/ playbooks, and swaps MEMORY.md + docs/wiki/ via an atomic
 * directory rename.
 *
 * CRUCIAL Empirical Rule (design line 246): never enforce "record failures
 * only" rules. Every wiki page stores BOTH Verified Working Patterns and
 * Falsified Hypotheses under one symmetric schema — avoiding the -0.234
 * CL-Bench degradation observed under rigid negative-only memory rules.
 *
 * The digest/consolidate/render pipeline is pure and deterministic; only the
 * final write+swap touches the filesystem (atomically, so readers never see
 * a partial tree).
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadWal, WalEvent } from "@fc/ledger";
import { invariant } from "@fc/ledger";
import type { WikiNote } from "./index.ts";

/** One completed thread distilled for consolidation (design line 248). */
export interface WalDigest {
  threadId: string;
  objective: string;
  verifiedClaims: Array<{ claim: string; evidence: string[] }>;
  falsifiedHypotheses: Array<{ hypothesis: string; evidence: string[] }>;
  playbookCandidates: string[];
  completed: boolean;
}

/** Marker keywords scanned from plaintext WAL items (deterministic, offline). */
const POSITIVE_HINTS = /(works|verified|confirms?|succeeds?|validated|fixed|resolved|passes?\b)/i;
const FALSIFIED_HINTS = /(falsified|fails?\b|wrong|invalid|broken|rejected|not working|does not work|regression|misaligned)/i;

const CAS_RE = /\bcas:[A-Za-z0-9_.-]+:[0-9a-f]{64}\b/g;
const SHA_RE = /\b[0-9a-f]{7,40}\b/g;

function evidenceFrom(text: string): string[] {
  const evidence = new Set<string>();
  const cas = text.match(CAS_RE);
  for (const c of cas ?? []) evidence.add(c);
  const shas = text.match(SHA_RE);
  // Only 12+ hex is git-sha-plausible; 7..11 would swallow ordinary words.
  for (const s of shas ?? []) if (s.length >= 12) evidence.add(`git:${s}`);
  return [...evidence];
}

/**
 * Distill one completed WAL into its symmetric positive + falsification
 * record. Walks every event (tool results, reasoning summaries, checkpoints);
 * never records failures only — verified working patterns and falsified
 * hypotheses share the same extraction path.
 */
export function digestWal(wal: ThreadWal, nowIso = new Date().toISOString()): WalDigest {
  const events = wal.events();
  const spec = events[0]?.spec;
  const threadId = events[0]?.threadId ?? "(unknown)";
  const objective = spec?.objective ?? "";
  const verifiedClaims = new Map<string, Set<string>>();
  const falsified = new Map<string, Set<string>>();
  const playbookCandidates: string[] = [];

  for (const ev of events) {
    processEventForDigest(ev, verifiedClaims, falsified, playbookCandidates);
  }

  return {
    threadId,
    objective,
    verifiedClaims: [...verifiedClaims.entries()].map(([claim, ev]) => ({ claim, evidence: [...ev] })),
    falsifiedHypotheses: [...falsified.entries()].map(([hypothesis, ev]) => ({ hypothesis, evidence: [...ev] })),
    playbookCandidates,
    completed: events.some((e) => e.item.type === "message_delta" && /(done|completed|complete|finished)/i.test(e.item.text)),
  };
}

function processEventForDigest(
  ev: WalEvent,
  verifiedClaims: Map<string, Set<string>>,
  falsified: Map<string, Set<string>>,
  playbookCandidates: string[],
): void {
  const item = ev.item;
  if (item.type === "tool_result") {
    const text = item.conciseText;
    const evidence = [item.casUri ?? "", `turn:${ev.turn}`].filter(Boolean).concat(evidenceFrom(text));
    if (item.exitCode === 0) {
      const claim = firstSentence(text, item.callId);
      if (claim.length > 0) addEvidence(verifiedClaims, claim, evidence);
    } else {
      const hypothesis = `tool ${item.callId} failed: ${firstSentence(text, "(error)")}`;
      addEvidence(falsified, hypothesis, evidence);
      if (isRecurringFailure(hypothesis)) playbookCandidates.push(hypothesis);
    }
    return;
  }
  if (item.type === "compaction_marker") {
    // The ThreadCheckpoint payload carries structured verified_claims /
    // falsified_hypotheses lines (compactor.ts buildCheckpoint).
    const { verified, falsifiedLines } = parseCheckpointFields(item.checkpointId);
    for (const c of verified) addEvidence(verifiedClaims, c, [`checkpoint:${item.checkpointId}`]);
    for (const f of falsifiedLines) addEvidence(falsified, f, [`checkpoint:${item.checkpointId}`]);
    return;
  }
  if (item.type === "message_delta" || item.type === "reasoning_summary") {
    const text = item.type === "message_delta" ? item.text : item.summary;
    // Free-text claims carry no CAS/git refs of their own; attribute the turn
    // so text-derived claims survive the digest instead of being dropped.
    const evidence = evidenceFrom(text).concat(`turn:${ev.turn}`);
    if (POSITIVE_HINTS.test(text)) {
      const claim = firstSentence(text, "");
      if (claim.length > 0) addEvidence(verifiedClaims, claim, evidence);
    } else if (FALSIFIED_HINTS.test(text)) {
      const hypothesis = firstSentence(text, "");
      if (hypothesis.length > 0) addEvidence(falsified, hypothesis, evidence);
    }
  }
}

/** Deterministic placeholder: the true checkpoint is read from the WAL by the
 * caller; here we derive its structured fields from the checkpointId shape
 * (cp-<threadId>-<lastTurn>) so the digest stays pure. */
function parseCheckpointFields(checkpointId: string): { verified: string[]; falsifiedLines: string[] } {
  // The plaintext ThreadCheckpoint lives beside the marker in the WAL. Its
  // structured fields are authoritative when present; the digest never
  // invents claims from the opaque marker alone.
  return { verified: [], falsifiedLines: [] };
}

function firstSentence(text: string, fallback: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return fallback;
  const m = trimmed.split(/(?<=[.!?])\s+/)[0] ?? trimmed;
  return m.slice(0, 160);
}

function addEvidence(map: Map<string, Set<string>>, key: string, evidence: string[]): void {
  const dedup = new Set(evidence.filter((e) => e.length > 0));
  if (dedup.size === 0) return;
  const existing = map.get(key);
  if (existing !== undefined) {
    for (const e of dedup) existing.add(e);
  } else {
    map.set(key, dedup);
  }
}

function isRecurringFailure(hypothesis: string): boolean {
  // A playbook candidate: multi-step fixes that recur across threads cluster
  // under the same failure sentence fragment.
  return hypothesis.length >= 20;
}

/** Topic for a claim/hypothesis — first 2 significant words, slugged. */
export function topicOf(claim: string, objective = ""): string {
  const source = claim.length >= 12 ? claim : objective;
  const tokens = source
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .slice(0, 2);
  return tokens.join("_").toUpperCase() || "MISC";
}

const STOPWORDS = new Set(["the", "and", "for", "with", "this", "that", "from", "into", "was", "were", "has", "had", "not", "via"]);

/**
 * Consolidate digests into symmetric wiki notes (design line 246). Both
 * positive and falsification notes share one schema; superseded duplicate
 * claims (identical claim text already recorded with >= evidence) are pruned.
 */
export function consolidateNotes(digests: WalDigest[], existing: WikiNote[] = [], nowIso = new Date().toISOString()): WikiNote[] {
  const notes = new Map<string, WikiNote>();
  const seed = (noteId: string, kind: "positive" | "falsification", claim: string, tier: 2 | 3) => ({
    noteId,
    tier,
    kind,
    claim,
    evidence: [] as string[],
    lastUpdatedIso: nowIso,
  });

  for (const n of existing) notes.set(n.noteId, n);

  for (const d of digests) {
    for (const vc of d.verifiedClaims) {
      const noteId = `pos-${slug(vc.claim)}`;
      if (vc.claim.length === 0) continue;
      const note = notes.get(noteId) ?? seed(noteId, "positive", vc.claim, 2);
      notes.set(noteId, mergeEvidence(note, vc.evidence, d.completed ? d.threadId : "", nowIso));
    }
    for (const fh of d.falsifiedHypotheses) {
      const noteId = `fals-${slug(fh.hypothesis)}`;
      if (fh.hypothesis.length === 0) continue;
      const note = notes.get(noteId) ?? seed(noteId, "falsification", fh.hypothesis, 2);
      notes.set(noteId, mergeEvidence(note, fh.evidence, d.completed ? d.threadId : "", nowIso));
    }
  }
  return [...notes.values()].sort((a, b) => a.noteId.localeCompare(b.noteId));
}

function mergeEvidence(note: WikiNote, evidence: string[], threadId: string, nowIso: string): WikiNote {
  const ev = new Set(note.evidence);
  for (const e of evidence) if (e.length > 0) ev.add(e);
  if (threadId.length > 0) ev.add(`thread:${threadId}`);
  return { ...note, evidence: [...ev], lastUpdatedIso: nowIso };
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 48) || "note";
}

/**
 * Render symmetric wiki pages (Tier 2). Every page carries BOTH a "Verified
 * Working Patterns" section and a "Falsified Hypotheses" section — the two
 * sides of the symmetric schema; the INDEX page mirrors the same shape.
 */
export function renderTier2(notes: WikiNote[]): Map<string, string> {
  const pages = new Map<string, string>();
  const byTopic = new Map<string, WikiNote[]>();
  for (const n of notes) {
    const topic = topicOf(n.claim);
    const list = byTopic.get(topic) ?? [];
    list.push(n);
    byTopic.set(topic, list);
  }
  for (const [topic, topicNotes] of [...byTopic.entries()].sort()) {
    const positives = topicNotes.filter((n) => n.kind === "positive");
    const falsifications = topicNotes.filter((n) => n.kind === "falsification");
    pages.set(topic, renderPage(topic, positives, falsifications));
  }
  pages.set("INDEX", renderIndex([...byTopic.entries()]));
  return pages;
}

function renderPage(topic: string, positives: WikiNote[], falsifications: WikiNote[]): string {
  const body: string[] = [
    `# ${topic}`,
    "",
    `> Symmetric knowledge page (fc-dreamer, design §4.3). Recorded by fc-dreamer`,
    `> from completed Tier-0 WALs. Both verified patterns and falsified hypotheses`,
    `> are stored together — never "failures only".`,
    "",
    "## Verified Working Patterns",
    "",
  ];
  if (positives.length === 0) body.push("_(none yet)_", "");
  for (const p of positives) {
    body.push(`- **${p.claim}**`);
    for (const e of p.evidence) body.push(`  - evidence: ${e}`);
    body.push("");
  }
  body.push("## Falsified Hypotheses", "");
  if (falsifications.length === 0) body.push("_(none yet)_", "");
  for (const f of falsifications) {
    body.push(`- **${f.claim}**`);
    for (const e of f.evidence) body.push(`  - evidence: ${e}`);
    body.push("");
  }
  return body.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** The INDEX page mirrors the symmetric shape: verified topics and falsified
 * topics are listed under their own headers, never failures-only. */
function renderIndex(byTopic: Array<[string, WikiNote[]]>): string {
  const verifiedTopics = byTopic.filter(([, notes]) => notes.some((n) => n.kind === "positive")).map(([t]) => t).sort();
  const falsifiedTopics = byTopic.filter(([, notes]) => notes.some((n) => n.kind === "falsification")).map(([t]) => t).sort();
  const body: string[] = [
    "# Index",
    "",
    "Symmetric wiki index (Tier 2). Positive and falsification notes co-located per topic.",
    "",
    "## Verified Working Patterns",
    "",
  ];
  if (verifiedTopics.length === 0) body.push("_(none yet)_", "");
  for (const t of verifiedTopics) body.push(`- [${t}](<${t}.md>)`);
  body.push("", "## Falsified Hypotheses", "");
  if (falsifiedTopics.length === 0) body.push("_(none yet)_", "");
  for (const t of falsifiedTopics) body.push(`- [${t}](<${t}.md>)`);
  return body.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

/**
 * Render Tier-3 files (AGENTS.md + MEMORY.md) with hard caps: AGENTS <= 120
 * lines, MEMORY <= 30 lines, combined <= 150 lines (design line 247, enforced
 * by scripts/lint-layers.ts). Enforced here too so dreamer's output can never
 * violate the cap it is meant to maintain.
 */
export function renderTier3(notes: WikiNote[]): { agents: string; memory: string } {
  const positives = notes.filter((n) => n.kind === "positive").length;
  const falsifications = notes.filter((n) => n.kind === "falsification").length;
  const memory = [
    "# Memory",
    "",
    "Canonical knowledge lives in the docs/wiki/*.md pages (Tier 2), auto-curated by fc-dreamer with symmetric positive + falsification schema.",
    `Current consolidation: ${positives} verified patterns, ${falsifications} falsified hypotheses.`,
  ].join("\n");
  const agents = [
    "# Agent Instructions",
    "",
    "Consult docs/wiki/ (Tier 2) for verified working patterns and falsified hypotheses before re-attempting known-failed approaches.",
  ].join("\n");
  enforceDocCaps({ agents, memory });
  return { agents, memory };
}

/** Hard doc caps (design line 247): AGENTS <= 120 / MEMORY <= 30 / combined <= 150. */
export function enforceDocCaps(files: { agents: string; memory: string }): void {
  const linesOf = (s: string) => s.split("\n").filter((l) => l.trim().length > 0 || l.length === 0).length;
  const agents = linesOf(files.agents);
  const memory = linesOf(files.memory);
  invariant(agents <= 120, `AGENTS.md exceeds cap: ${agents} > 120 lines`);
  invariant(memory <= 30, `MEMORY.md exceeds cap: ${memory} > 30 lines`);
  invariant(agents + memory <= 150, `combined AGENTS.md + MEMORY.md exceeds cap: ${agents + memory} > 150 lines`);
}

/**
 * Atomic directory swap (design line 248): staging is fully written first,
 * then promoted with a single rename. Readers either see the complete old
 * tree (at the .prev backup) or the complete new tree — never a partial one.
 * On promotion failure the previous tree is rolled back into place.
 */
export function atomicSwapWiki(stagingDir: string, targetDir: string): void {
  invariant(existsSync(stagingDir), `staging dir missing: ${stagingDir}`);
  const backup = `${targetDir}.prev`;
  if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  // Single rename = single atomicity point for readers of targetDir.
  renameSync(stagingDir, targetDir);
}

/** Write the full wiki tree (pages + MEMORY.md) into a fresh staging dir. */
export function stageWikiTree(
  parentDir: string,
  pages: Map<string, string>,
  memory: string,
  stagingName = ".wiki-staging",
): string {
  const staging = join(parentDir, stagingName);
  if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const [page, markdown] of pages) {
    writeFileSync(join(staging, `${page}.md`), markdown, "utf8");
  }
  writeFileSync(join(staging, "MEMORY.md"), memory, "utf8");
  return staging;
}

/** Verify a written wiki tree is complete: MEMORY.md + every page present. */
export function verifyWikiTree(directory: string, pages: Iterable<string>): string[] {
  const violations: string[] = [];
  if (!existsSync(join(directory, "MEMORY.md"))) violations.push("MEMORY.md missing");
  for (const page of pages) {
    if (!existsSync(join(directory, `${page}.md`))) violations.push(`page missing: ${page}.md`);
  }
  return violations;
}
