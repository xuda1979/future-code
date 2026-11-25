import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest } from "../../src/harness/foundry/kernel.ts";
import {
  StateHost,
  deltaDigestFor,
  stateHostEnabled,
  residentSavings,
  compareColdAndWarm,
  admitStateHost,
  STATE_HOST_ENV,
  type HostAdvertisement,
  type HostBase,
  type HostOperation,
  type StateHostBackend,
} from "../../src/harness/foundry/swarm/durable/stateHost.ts";

const BASE = "a".repeat(64);
const OTHER = "b".repeat(64);
const INPUT = "c".repeat(64);
const VERSION = "node-22.16";
const OPS: HostOperation[] = [{ name: "apply_patch", version: 1, inputDigest: INPUT }];

function backendOf(over: Partial<HostAdvertisement> = {}) {
  const applied: { base: string; ops: HostOperation[] }[] = [];
  const discarded: string[] = [];
  const mounted: HostBase[] = [];
  const evicted: string[] = [];
  const advertisement: HostAdvertisement = {
    schema: 1,
    version: VERSION,
    device: "cpu:test",
    residentBytes: 1000,
    memoryLimitBytes: 1_000_000,
    isolation: "overlay",
    operations: [{ name: "apply_patch", version: 1 }, { name: "tokenize", version: 2 }],
    ...over,
  };
  const backend: StateHostBackend = {
    advertise: () => advertisement,
    apply: (base, ops) => { applied.push({ base, ops: ops.map(op => ({ ...op })) }); },
    evaluate: delta => ({ scoreDigest: digest({ kind: "score", delta }) }),
    publish: delta => ({ digest: digest({ kind: "artifact", delta }) }),
    discard: delta => { discarded.push(delta); },
    mountBase: base => { mounted.push({ ...base }); },
    evictBase: d => { evicted.push(d); },
  };
  return { backend, advertisement, applied, discarded, mounted, evicted };
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "state-host-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const open = (host: StateHost, baseDigest = BASE, leaseMs = 60_000) =>
  host.begin({ baseDigest, baseVersion: VERSION, lease: "lease-1", leaseMs, operations: OPS });

test("state host is opt-in until an experiment measures a win", () => {
  assert.equal(stateHostEnabled({}), false);
  assert.equal(stateHostEnabled({ [STATE_HOST_ENV]: "0" }), false);
  assert.equal(stateHostEnabled({ [STATE_HOST_ENV]: "1" }), true);
});

test("mount negotiates runtime version and memory before recording a base", () => {
  withDir(dir => {
    const host = new StateHost(dir, backendOf().backend);
    const first = host.mount({ digest: BASE, version: VERSION });
    assert.equal(first.resumed, false);
    assert.equal(first.advertisement.device, "cpu:test");
    // A second mount of the same base is idempotent, not a second load.
    const second = host.mount({ digest: BASE, version: VERSION });
    assert.equal(second.resumed, true);
    assert.equal(host.pointer()?.digest, BASE);

    assert.throws(() => host.mount({ digest: OTHER, version: "node-20.0" }), /runtime version mismatch/);
    const tight = new StateHost(dir, backendOf({ residentBytes: 5_000, memoryLimitBytes: 1_000 }).backend);
    assert.throws(() => tight.mount({ digest: OTHER, version: VERSION }), /memory limit/);
  });
});

test("a transaction is tied to base, lease and owner generation and rejects unsupported deltas", () => {
  withDir(dir => {
    const host = new StateHost(dir, backendOf().backend, { owner: 3 });
    host.mount({ digest: BASE, version: VERSION });
    assert.throws(
      () => host.begin({ baseDigest: OTHER, baseVersion: VERSION, lease: "l", leaseMs: 10, operations: OPS }),
      /base is not mounted/,
    );
    assert.throws(
      () => host.begin({ baseDigest: BASE, baseVersion: "node-other", lease: "l", leaseMs: 10, operations: OPS }),
      /base version mismatch/,
    );
    assert.throws(
      () => host.begin({
        baseDigest: BASE, baseVersion: VERSION, lease: "l", leaseMs: 10,
        operations: [{ name: "apply_patch", version: 9, inputDigest: INPUT }],
      }),
      /unsupported operation apply_patch@9/,
    );
    const { transaction } = open(host);
    assert.equal(transaction.owner, 3);
    assert.equal(transaction.status, "OPEN");
    assert.equal(transaction.baseDigest, BASE);
    assert.equal(transaction.deltaDigest, deltaDigestFor(BASE, OPS));
    assert.ok(Date.parse(transaction.leaseExpiresAt) > Date.now());
  });
});

test("a retried apply is one delta; uncommitted writes stay private", () => {
  withDir(dir => {
    const fake = backendOf();
    const host = new StateHost(dir, fake.backend);
    host.mount({ digest: BASE, version: VERSION });
    const first = open(host);
    const retry = open(host);
    assert.equal(retry.replayed, true);
    assert.equal(retry.transaction.id, first.transaction.id);
    assert.equal(fake.applied.length, 1);

    host.evaluate(first.transaction.id, "eval.accuracy");
    // Work is evaluated but not published: the pointer and base are untouched.
    assert.equal(host.pointer()?.digest, BASE);
    assert.equal(fake.applied[0].base, BASE);
    assert.equal(host.resident().every(b => b.digest === BASE), true);
  });
});

test("publish requires an evaluation, then compare-and-swaps the base", () => {
  withDir(dir => {
    const fake = backendOf();
    const host = new StateHost(dir, fake.backend);
    host.mount({ digest: BASE, version: VERSION });
    const { transaction } = open(host);
    assert.throws(() => host.publish(transaction.id), /has not been evaluated/);

    host.evaluate(transaction.id, "eval.accuracy");
    const published = host.publish(transaction.id);
    assert.equal(published.status, "PUBLISHED");
    const artifact = published.publishedDigest!;
    assert.match(artifact, /^[a-f0-9]{64}$/);
    assert.equal(host.pointer()?.digest, artifact);

    // Replayed publish returns the same digest instead of a second artifact.
    const replay = host.publish(transaction.id);
    assert.equal(replay.publishedDigest, artifact);

    // A different delta against the old base loses the CAS: the base moved.
    const stale = host.begin({
      baseDigest: BASE, baseVersion: VERSION, lease: "lease-2", leaseMs: 60_000,
      operations: [{ name: "apply_patch", version: 1, inputDigest: digest({ second: true }) }],
    });
    host.evaluate(stale.transaction.id, "eval.accuracy");
    assert.throws(() => host.publish(stale.transaction.id), /base advanced/);
  });
});

test("an expired lease cannot publish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "state-host-"));
  try {
    const host = new StateHost(dir, backendOf().backend);
    host.mount({ digest: BASE, version: VERSION });
    const { transaction } = open(host, BASE, 5);
    host.evaluate(transaction.id, "eval.accuracy");
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.throws(() => host.publish(transaction.id), /lease expired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a superseded owner cannot act on a newer owner's transaction", () => {
  withDir(dir => {
    const fake = backendOf();
    const newer = new StateHost(dir, fake.backend, { owner: 2 });
    newer.mount({ digest: BASE, version: VERSION });
    const { transaction } = open(newer);
    newer.evaluate(transaction.id, "eval.accuracy");

    const older = new StateHost(dir, fake.backend, { owner: 1 });
    assert.throws(() => older.publish(transaction.id), /newer owner generation/);
    // The legitimate owner publishes.
    assert.equal(newer.publish(transaction.id).status, "PUBLISHED");
  });
});

test("rollback discards the private delta; published work is immutable", () => {
  withDir(dir => {
    const fake = backendOf();
    const host = new StateHost(dir, fake.backend);
    host.mount({ digest: BASE, version: VERSION });
    const { transaction } = open(host);
    const rolled = host.rollback(transaction.id);
    assert.equal(rolled.status, "ROLLED_BACK");
    assert.equal(fake.discarded.includes(transaction.deltaDigest), true);

    // A rolled-back delta is dead work, so retrying it is a fresh transaction.
    const again = open(host);
    assert.equal(again.replayed, false);
    assert.notEqual(again.transaction.id, transaction.id);

    host.evaluate(again.transaction.id, "eval.accuracy");
    host.publish(again.transaction.id);
    assert.throws(() => host.rollback(again.transaction.id), /is PUBLISHED/);
  });
});

test("recovery reloads the last published base and reconciles open transactions by id", () => {
  withDir(dir => {
    const fake = backendOf();
    const host = new StateHost(dir, fake.backend);
    host.mount({ digest: BASE, version: VERSION });
    const { transaction } = open(host);
    const delta = transaction.deltaDigest;

    // Simulate a host crash: a fresh controller reopens the same journal.
    const restarted = new StateHost(dir, fake.backend);
    const reconciled = restarted.recover();
    assert.equal(reconciled.pointer, BASE);
    assert.deepEqual(reconciled.incomplete, [transaction.id]);
    assert.equal(reconciled.discarded.includes(delta), true);
    assert.equal(fake.mounted.at(-1)?.digest, BASE);
    assert.equal(restarted.transaction(transaction.id)?.status, "INCOMPLETE");

    // Running it again is a no-op once the journal is clean.
    const clean = restarted.recover();
    assert.deepEqual(clean.incomplete, []);
    assert.deepEqual(clean.discarded, []);
  });
});

test("eviction honours the watermark and protects the pointer and open bases", () => {
  withDir(dir => {
    const fake = backendOf();
    const host = new StateHost(dir, fake.backend);
    host.mount({ digest: BASE, version: VERSION });
    host.mount({ digest: OTHER, version: VERSION });
    const { transaction } = open(host, OTHER);

    // Pointer base and open-transaction base are both protected: nothing fits.
    assert.deepEqual(host.evict(1000), []);

    // Once the transaction is rolled back, the inactive base can be evicted.
    host.rollback(transaction.id);
    assert.deepEqual(host.evict(1000), [OTHER]);
    assert.deepEqual(fake.evicted, [OTHER]);
    assert.equal(host.resident().some(b => b.digest === OTHER), false);
    // The pointer base is still resident.
    assert.equal(host.pointer()?.digest, BASE);
    assert.equal(host.resident().some(b => b.digest === BASE), true);
  });
});

test("the declared cost rule reproduces the plan's worked example", () => {
  // L=90s, W=10s, H=30s, O=3s, N=10 -> 1,000 s cold, 250 s resident.
  const savings = residentSavings({
    coldLoadMs: 90_000, workMs: 10_000, setupMs: 30_000, overheadMs: 3_000, reuseCount: 10,
  });
  assert.equal(savings.coldMs, 1_000_000);
  assert.equal(savings.residentMs, 250_000);
  assert.equal(savings.savedMs, 750_000);
  assert.equal(savings.worthResident, true);

  // A single evaluation never repays the host setup: N(L-O) <= L+H.
  assert.equal(residentSavings({
    coldLoadMs: 90_000, workMs: 10_000, setupMs: 30_000, overheadMs: 3_000, reuseCount: 1,
  }).worthResident, false);
});

test("admission refuses a host that does not repay cold load or does not fit memory", () => {
  const good = { coldLoadMs: 90_000, workMs: 10_000, setupMs: 30_000, overheadMs: 3_000, reuseCount: 10 };
  assert.equal(admitStateHost({ ...good, residentBytes: 1000, memoryLimitBytes: 1000 }).admit, true);

  const tooBig = admitStateHost({ ...good, residentBytes: 2000, memoryLimitBytes: 1000 });
  assert.equal(tooBig.admit, false);
  assert.match(tooBig.reason, /exceed limit/);

  const notWorth = admitStateHost({ ...good, reuseCount: 1, residentBytes: 1000, memoryLimitBytes: 1000 });
  assert.equal(notWorth.admit, false);
  assert.match(notWorth.reason, /does not repay cold load/);
});

test("cold and warm results must match exactly or within a declared tolerance", () => {
  const a = digest({ result: "same" });
  const b = digest({ result: "different" });
  assert.equal(compareColdAndWarm({ digest: a }, { digest: a }).equivalent, true);

  const noTolerance = compareColdAndWarm({ digest: a }, { digest: b });
  assert.equal(noTolerance.equivalent, false);
  assert.match(noTolerance.reason, /no tolerance/);

  const within = compareColdAndWarm({ digest: a }, { digest: b }, { absolute: 0.01, cold: 0.5, warm: 0.505 });
  assert.equal(within.equivalent, true);

  const outside = compareColdAndWarm({ digest: a }, { digest: b }, { absolute: 0.001, cold: 0.5, warm: 0.62 });
  assert.equal(outside.equivalent, false);
  assert.match(outside.reason, /outside tolerance/);
});
