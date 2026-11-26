/**
 * falsified_ledger — bounded append-only memory of retired branches.
 *
 * Gap: the planner sees at most six recent receipts. By hour 48 (epoch 5,
 * attempt 30+) a failed candidate from epoch 1 has scrolled out, so the planner
 * re-invents hypotheses that already failed on day 1 and burns its four-turn
 * decision budget on host deduplication rejections.
 *
 * A flat "4 KB of records" is ~20 entries and overflows before hour 48, so the
 * budget splits: 1 KB most-recent full records + 3 KB one-line-per-epoch digest.
 * Full detail stays out of line, referenced by digest.
 */
import { digest, invariant } from "../foundry/kernel.ts";
import type { FalsifiedEntry } from "./types.ts";

export const LEDGER_SCHEMA = 1;
export const RECENT_BUDGET_BYTES = 1024;
export const EPOCH_BUDGET_BYTES = 3072;
export const MAX_LEDGER_BYTES = RECENT_BUDGET_BYTES + EPOCH_BUDGET_BYTES;

function assertEntry(e: FalsifiedEntry): void {
  invariant(Number.isSafeInteger(e.epoch) && e.epoch >= 1, "invalid falsified epoch");
  invariant(typeof e.hypothesisId === "string" && e.hypothesisId.length > 0 && e.hypothesisId.length <= 128,
    "invalid falsified hypothesis id");
  invariant(/^[a-f0-9]{64}$/.test(e.changeDigest), "invalid falsified change digest");
  invariant(Number.isFinite(e.comparableDelta), "invalid falsified delta");
  invariant(typeof e.failureReason === "string" && e.failureReason.length > 0, "invalid falsified reason");
}

export function entryKey(e: Pick<FalsifiedEntry, "hypothesisId" | "changeDigest">): string {
  return `${e.hypothesisId}:${e.changeDigest}`;
}

export class FalsifiedLedger {
  private readonly entries: FalsifiedEntry[] = [];

  /** Append a retired hypothesis or rejected candidate. Idempotent on
   *  (hypothesisId, changeDigest): a re-proposal cannot double-count. */
  record(entry: FalsifiedEntry): void {
    assertEntry(entry);
    if (this.entries.some(e => entryKey(e) === entryKey(entry))) return;
    this.entries.push({
      epoch: entry.epoch,
      hypothesisId: entry.hypothesisId.slice(0, 128),
      changeDigest: entry.changeDigest,
      comparableDelta: entry.comparableDelta,
      failureReason: entry.failureReason.slice(0, 160),
    });
    // Append-only insertion order is the epoch order; Array.sort is stable.
    this.entries.sort((a, b) => a.epoch - b.epoch);
  }

  /** True when this exact change was already falsified. */
  isFalsified(hypothesisId: string, changeDigest: string): boolean {
    return this.entries.some(e => e.hypothesisId === hypothesisId && e.changeDigest === changeDigest);
  }

  size(): number { return this.entries.length; }

  /** Render the planner projection within the byte budget. */
  render(): string {
    const recent = this.entries.slice(-20);
    let recentText = recent.map(e => JSON.stringify({
      epoch: e.epoch, hypothesisId: e.hypothesisId, changeDigest: e.changeDigest.slice(0, 16),
      comparableDelta: e.comparableDelta, failureReason: e.failureReason.slice(0, 96),
    })).join("\n");
    while (Buffer.byteLength(recentText) > RECENT_BUDGET_BYTES && recent.length > 1) {
      recent.shift();
      recentText = recent.map(e => JSON.stringify({
        epoch: e.epoch, hypothesisId: e.hypothesisId, changeDigest: e.changeDigest.slice(0, 16),
        comparableDelta: e.comparableDelta, failureReason: e.failureReason.slice(0, 96),
      })).join("\n");
    }

    const byEpoch = new Map<number, { count: number; reasons: Map<string, number> }>();
    for (const e of this.entries) {
      const bucket = byEpoch.get(e.epoch) ?? { count: 0, reasons: new Map<string, number>() };
      bucket.count++;
      const key = e.failureReason.slice(0, 48);
      bucket.reasons.set(key, (bucket.reasons.get(key) ?? 0) + 1);
      byEpoch.set(e.epoch, bucket);
    }
    const digestLines = [...byEpoch.entries()].sort((a, b) => a[0] - b[0]).map(([epoch, b]) => {
      const top = [...b.reasons.entries()].sort((x, y) => y[1] - x[1]).slice(0, 2)
        .map(([reason, n]) => `${n}x ${reason}`).join("; ");
      return `e${epoch}: ${b.count} retired (${top})`;
    });
    let digestText = digestLines.join("\n");
    while (Buffer.byteLength(digestText) > EPOCH_BUDGET_BYTES && digestLines.length > 1) {
      digestLines.shift();
      digestText = digestLines.join("\n");
    }

    const body = `RETIRED HYPOTHESES (do not re-propose; full detail by digest)\n` +
      `recent:\n${recentText}\nera:\n${digestText}`;
    invariant(Buffer.byteLength(body) <= MAX_LEDGER_BYTES + 512, "falsified projection exceeds byte bound");
    return body.length > MAX_LEDGER_BYTES ? body.slice(0, MAX_LEDGER_BYTES) : body;
  }

  /** Content address for audit references. */
  projectionDigest(): string {
    return digest({ entries: this.entries, schema: LEDGER_SCHEMA });
  }
}
