import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { chunkPayload, verifyChunks, verifyFile, verifiedWrite, firstDivergence } from "../../src/harness/foundry/swarm/durable/transfer.ts";
import { lintShellCommand, shellQuote, safeEnvDump } from "../../src/harness/foundry/swarm/durable/shellLint.ts";

function payloadOf(size: number, seed = 1): Uint8Array {
  const bytes = Buffer.allocUnsafe(size);
  let state = seed;
  for (let i = 0; i < size; i++) {
    state = (state * 48271) % 2147483647;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

test("chunkPayload manifests round-trip on clean payloads", () => {
  for (const size of [0, 1, 63, 64, 65, 1000, 65536, 65537]) {
    const payload = payloadOf(size);
    const manifest = chunkPayload(payload, 64);
    assert.deepEqual(verifyChunks(payload, manifest), [], `size ${size}`);
    assert.equal(manifest.totalBytes, size);
    assert.equal(manifest.chunkBytes.reduce((a, b) => a + b, 0), size);
  }
});

test("verifyChunks detects every planted corruption class", () => {
  const payload = payloadOf(4096, 7);
  const manifest = chunkPayload(payload, 512);

  // Truncation (the 315000 vs 315205 failure).
  const truncated = payload.subarray(0, 3150);
  assert.ok(verifyChunks(truncated, manifest).some(v => v.includes("length divergence")));

  // Bit flip in the middle chunk.
  const flipped = Buffer.from(payload);
  flipped[2000] ^= 0xff;
  assert.ok(verifyChunks(flipped, manifest).some(v => v.includes("hash mismatch")));

  // Chunk-boundary corruption: flip the last byte of chunk 0.
  const boundary = Buffer.from(payload);
  boundary[511] ^= 0x01;
  assert.ok(verifyChunks(boundary, manifest).length > 0);

  // Insertion (payload grew).
  const grown = Buffer.concat([payload, Buffer.from([0])]);
  assert.ok(verifyChunks(grown, manifest).some(v => v.includes("length divergence")));

  // Manifest tampering: wrong total.
  const tampered = { ...manifest, totalBytes: manifest.totalBytes + 1 };
  assert.ok(verifyChunks(payload, tampered).length > 0);
});

test("verifiedWrite writes atomically and reads back clean, leaving no temp files", () => {
  const dir = mkdtempSync(join(tmpdir(), "transfer-test-"));
  try {
    const payload = payloadOf(100_000, 3);
    const destination = join(dir, "deploy", "trainer.tar");
    const receipt = verifiedWrite(payload, destination, { chunkSize: 8192 });
    assert.equal(receipt.bytesWritten, 100_000);
    assert.ok(receipt.contentHash.length === 64);
    assert.deepEqual(verifyFile(destination, receipt.manifest), []);
    assert.equal(firstDivergence(payload, readFileSync(destination)), -1);
    // No temp litter after success.
    assert.deepEqual(readdirSync(join(dir, "deploy")).sort(), ["trainer.tar"]);
    // Overwrite works.
    const second = verifiedWrite(payloadOf(50, 4), destination);
    assert.deepEqual(verifyFile(destination, second.manifest), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifiedWrite throws and leaves no destination when verification fails mid-write", () => {
  const dir = mkdtempSync(join(tmpdir(), "transfer-test-"));
  const destination = join(dir, "payload.bin");
  try {
    const payload = payloadOf(2048);
    // Corrupt the temp file after the first chunks land; the final
    // read-back verify must catch it, clean the temp, and not rename.
    let flipped = false;
    assert.throws(() => verifiedWrite(payload, destination, {
      chunkSize: 64,
      onProgress: (written) => {
        if (written === 128 && !flipped) {
          flipped = true;
          const temp = join(dir, `.payload.bin.${process.pid}.tmp`);
          const body = readFileSync(temp);
          body[100] ^= 0xff;
          writeFileSync(temp, body);
        }
      },
    }), /verified write failed/);
    assert.equal(existsSync(destination), false);
    assert.equal(existsSync(join(dir, `.payload.bin.${process.pid}.tmp`)), false);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shellLint flags the observed failure: unquoted URL ampersand", () => {
  const bad = `curl -o env.sh http://host/setup?user=me&token=abc&next=1`;
  const findings = lintShellCommand(bad);
  assert.ok(findings.some(f => f.rule === "unquoted-ampersand" && f.severity === 1));
  // The same command, quoted, is clean of that rule.
  const good = `curl -o env.sh 'http://host/setup?user=me&token=abc&next=1'`;
  assert.ok(!lintShellCommand(good).some(f => f.rule === "unquoted-ampersand"));
});

test("shellLint flags unquoted expansions and pipes, ignores safe quoting", () => {
  assert.ok(lintShellCommand(`echo $URL | jq .`).some(f => f.rule === "unquoted-expansion"));
  assert.ok(lintShellCommand(`echo $URL | jq .`).some(f => f.rule === "unquoted-pipe"));
  assert.ok(lintShellCommand(`echo '$URL' | jq .`).some(f => f.rule === "unquoted-pipe"));
  assert.deepEqual(lintShellCommand(`echo '$URL'`), []);
  assert.deepEqual(lintShellCommand(`echo "$URL"`).filter(f => f.severity <= 2), []);
  // Comments are not linted.
  assert.deepEqual(lintShellCommand(`# echo $URL & http://x?y=1&z=2`), []);
});

test("shellLint flags command length divergence when expectedBytes given", () => {
  const command = `echo hello`;
  const findings = lintShellCommand(command, { expectedBytes: 12345 });
  assert.ok(findings.some(f => f.rule === "length-divergence" && f.severity === 1));
  assert.ok(!lintShellCommand(command, { expectedBytes: Buffer.byteLength(command) }).some(f => f.rule === "length-divergence"));
});

test("shellQuote survives every metacharacter and round-trips through sh", () => {
  const nasty = `a&b|c;d$e\`f"g'h\\i j`;
  const quoted = shellQuote(nasty);
  // The quoted string must contain no unquoted metacharacter.
  assert.ok(lintShellCommand(`export X=${quoted}`).every(f => f.severity === 3));
  // Round-trip: sh prints the original.
  const result = spawnSync("/bin/sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, nasty);
});

test("safeEnvDump quotes values so a URL survives the ampersand", () => {
  const dump = safeEnvDump({
    TRAIN_URL: "http://host/v1/chat?model=x&key=y",
    PLAIN: "value",
    SEMI: "a;b|c",
  });
  // Every exported line must lint clean at severity 1.
  for (const line of dump.trim().split("\n")) {
    assert.ok(lintShellCommand(line).every(f => f.severity !== 1), line);
  }
  // Round-trip through sh.
  const result = spawnSync("/bin/sh", ["-c", `${dump} printf %s "$TRAIN_URL"`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "http://host/v1/chat?model=x&key=y");
});

test("shellLint ignores heredoc content lines and continuation-safe strings", () => {
  // A URL inside a single-quoted heredoc body must not be flagged.
  const command = [
    `cat <<'EOF' > config.yaml`,
    `url: http://host/path?a=1&b=2`,
    `EOF`,
  ].join("\n");
  assert.deepEqual(lintShellCommand(command), []);
});
