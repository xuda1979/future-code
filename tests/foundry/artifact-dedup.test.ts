import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/harness/foundry/store.ts";
import { digest } from "../../src/harness/foundry/kernel.ts";

// Content-addressed artifacts dedup by hash. A repeated artifact() must NOT
// rewrite the file (the write+fsync+link+dir-fsync sequence dominated
// steady-state claim/publish/accept loops: ~73% self-time in the 3000-task
// cohort test), but it MUST still verify the stored bytes so tampering throws.
test("repeated artifact() reuses verified bytes without rewriting the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dedup-"));
  try {
    const s = await Store.open(join(dir, "state"));
    try {
      const value = { schema: 1, note: "shared bytes reused across tasks" };
      const hash = s.artifact(value);
      const path = join(s.root, "artifacts", `${hash}.json`);
      const before = statSync(path).mtimeMs;
      const beforeIno = statSync(path).ino;
      // A real rewrite would churn mtime (and, via link/unlink, the pending
      // temp file). Sleep past mtime resolution so any rewrite is observable.
      await new Promise(r => setTimeout(r, 20));
      for (let i = 0; i < 50; i++) assert.equal(s.artifact({ ...value }), hash);
      assert.equal(statSync(path).mtimeMs, before, "existing artifact content must not be rewritten");
      assert.equal(statSync(path).ino, beforeIno, "existing artifact must not be relinked/replaced");
      assert.deepEqual(s.readArtifact(hash), value);
      // No stray .pending-* temp files leaked from the dedup fast path.
      assert.equal(readdirSync(join(s.root, "artifacts")).filter(f => f.startsWith(".pending-")).length, 0);
    } finally { s.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("artifact() still detects a corrupted stored blob on the dedup fast path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dedup-corrupt-"));
  try {
    const s = await Store.open(join(dir, "state"));
    try {
      const value = { schema: 1, payload: "integrity matters" };
      const hash = s.artifact(value);
      const path = join(s.root, "artifacts", `${hash}.json`);
      writeFileSync(path, JSON.stringify({ schema: 1, payload: "tampered" }));
      assert.throws(() => s.artifact(value), /integrity/);
      assert.throws(() => s.readArtifact(hash), /integrity/);
    } finally { s.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
