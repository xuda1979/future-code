import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactLedger, LEDGER_SCHEMA, validateArtifact } from "../../src/harness/foundry/swarm/durable/artifacts.ts";

function artifact(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    id: "reports/findings.md",
    path: "reports/findings.md",
    summary: "Post-training evaluation findings",
    origin: { session: "sess-20261121", turn: 42 },
    createdAt: new Date("2026-11-21T17:40:00Z").toISOString(),
    ...over,
  };
}

test("records an artifact and returns it with O(1) lookup", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const ledger = new ArtifactLedger(dir);
    const recorded = ledger.record(artifact() as never);
    assert.equal(recorded.id, "reports/findings.md");
    assert.equal(recorded.supersedes, undefined);
    const found = ledger.get("reports/findings.md");
    assert.ok(found);
    assert.equal(found!.origin.turn, 42);
    assert.equal(found!.summary, "Post-training evaluation findings");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("re-recording the same id supersedes the prior version", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const ledger = new ArtifactLedger(dir);
    ledger.record(artifact() as never);
    const second = ledger.record(artifact({
      summary: "Findings v2 (expanded)",
      origin: { session: "sess-20261122", turn: 7 },
    }) as never);
    // First re-record supersedes the original record's id.
    assert.equal(second.supersedes, "reports/findings.md");
    const history = ledger.history("reports/findings.md");
    assert.equal(history.length, 2);
    assert.equal(history[0]!.summary, "Findings v2 (expanded)");
    assert.equal(history[1]!.summary, "Post-training evaluation findings");
    // Only one artifact record per id.
    assert.equal(ledger.size(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ledger survives restart with full provenance", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const first = new ArtifactLedger(dir);
    first.record(artifact() as never);
    first.record(artifact({ id: "reports/metrics.csv", path: "reports/metrics.csv",
      summary: "Evaluation metrics dump", origin: { session: "sess-20261121", turn: 43 } }) as never);
    // Simulated compaction/restart: a fresh instance reads the same disk state.
    const reloaded = new ArtifactLedger(dir);
    assert.equal(reloaded.size(), 2);
    const found = reloaded.get("reports/findings.md");
    assert.ok(found);
    assert.equal(found!.origin.session, "sess-20261121");
    assert.equal(reloaded.bySession("sess-20261121").length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("validation rejects malformed artifact records", () => {
  const bad = [
    artifact({ schema: 2 }),
    artifact({ id: "" }),
    artifact({ id: "with\0null" }),
    artifact({ path: "" }),
    artifact({ summary: "x".repeat(2049) }),
    artifact({ origin: { session: "", turn: 1 } }),
    artifact({ origin: { session: "s", turn: -1 } }),
    artifact({ origin: { session: "s", turn: 1.5 } }),
    artifact({ origin: { session: "s", turn: "one" } }),
    artifact({ createdAt: "not-a-date" }),
    artifact({ supersedes: "" }),
    null,
  ];
  for (const record of bad) {
    assert.throws(() => validateArtifact(record as never), undefined, `should reject: ${JSON.stringify(record)?.slice(0, 60)}`);
  }
});

test("ledger bound and byte overhead: 100 artifacts cost well under 4KB each", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const ledger = new ArtifactLedger(dir);
    for (let i = 0; i < 100; i++) {
      ledger.record(artifact({ id: `art-${i}`, path: `out/art-${i}.json`,
        summary: `Artifact ${i}`, origin: { session: "sess-bulk", turn: i } }) as never);
    }
    assert.equal(ledger.size(), 100);
    const log = readFileSync(join(dir, "artifacts.log"), "utf8");
    const perArtifact = Buffer.byteLength(log) / 100;
    assert.ok(perArtifact < 4096, `per-artifact overhead ${perArtifact}B exceeds 4KB bar`);
    assert.ok(perArtifact > 10, "fixture too small to be a meaningful measurement");
    // Compaction is the store's: ledger.get stays O(1) after a compaction event.
    const reloaded = new ArtifactLedger(dir);
    assert.equal(reloaded.get("art-99")!.origin.turn, 99);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("LEDGER_SCHEMA is 1", () => {
  assert.equal(LEDGER_SCHEMA, 1);
});
