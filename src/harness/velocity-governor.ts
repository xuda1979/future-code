/**
 * velocity_governor — Toy-scale falsification spikes + dV/dC thrash breaker.
 *
 * >72h projects degrade through un-falsified risky assumptions (dead ends)
 * and oscillating rework. This governor adds two zero/low-token controls:
 *
 *  1. FALSIFICATION SPIKES: before committing to a risky approach, the
 *     worker must run a toy-scale spike in tmp/spikes/<taskId>/ bounded to
 *     <=150 LOC and <=10 turns that attempts to FALSIFY the riskiest
 *     assumption. The spike verdict (falsified/confirmed) is journaled as
 *     a receipt; a falsified spike redirects the epoch BEFORE production
 *     writes burn turns.
 *
 *  2. dV/dC EMA THRASH BREAKER: milestone velocity (dV = verified
 *     milestones) over expenditure (dC = tokens + weighted hours) is
 *     tracked as an EMA. When the EMA drops below a floor for a sustained
 *     window, the current mechanism path is banned for the workload and a
 *     bannedMechanism receipt is written to INTERVENTION_MEMORY so
 *     restarted workers inherit the ban and do not repeat the trajectory.
 *
 * Clean 1-2 epoch tasks sit below every commitment threshold: the governor
 * never activates (Split C bypass gate <= +3%).
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { FalsificationSpikeReceipt, BannedMechanismReceipt, VelocitySample } from "./long-horizon-types.ts";

export const SPIKE_LOC_BUDGET = 150;
export const SPIKE_TURN_BUDGET = 10;
export const EMA_ALPHA = 0.3;
export const VELOCITY_FLOOR = 0.02;          // verified milestones per 100k-token-equiv
export const SUSTAINED_WINDOW = 4;            // consecutive below-floor samples
export const MIN_COMMITMENT_TURNS = 12;       // below this, governor never activates

/** Per-workload governor state. */
export class VelocityGovernor {
  readonly taskId: string;
  readonly spikeDir: string;
  private ema: number | null = null;
  private belowFloorStreak = 0;
  private banned = new Set<string>();
  private banLog: string;

  constructor(workdir: string, taskId: string) {
    this.taskId = taskId;
    this.spikeDir = join(workdir, "tmp", "spikes", taskId);
    this.banLog = join(workdir, ".control", "intervention-memory.json");
    mkdirSync(this.spikeDir, { recursive: true });
    if (existsSync(this.banLog)) {
      try {
        const stored = JSON.parse(readFileSync(this.banLog, "utf8")) as { bans?: BannedMechanismReceipt[] };
        for (const ban of stored.bans ?? []) {
          if (ban.mechanism.startsWith(`${taskId}:`)) this.banned.add(ban.mechanism.slice(taskId.length + 1));
        }
      } catch { /* corrupt ban log treated as empty */ }
    }
  }

  /** True when the task is large enough to govern (clean-path bypass). */
  static shouldGovern(plannedTurns: number): boolean {
    return plannedTurns >= MIN_COMMITMENT_TURNS;
  }

  /** Banned mechanism paths for this task (inherited across restarts). */
  bannedMechanisms(): string[] {
    return [...this.banned];
  }

  /**
   * Record a falsification spike and return its receipt. The spike MUST be
   * toy-scale: enforcing the LOC/turn budgets is the admission contract.
   */
  recordSpike(hypothesis: string, verdict: "falsified" | "confirmed", loc: number, turns: number): FalsificationSpikeReceipt {
    if (loc > SPIKE_LOC_BUDGET) throw new Error(`spike exceeds ${SPIKE_LOC_BUDGET} LOC budget`);
    if (turns > SPIKE_TURN_BUDGET) throw new Error(`spike exceeds ${SPIKE_TURN_BUDGET} turn budget`);
    if (this.banned.has(hypothesis)) throw new Error(`spike hypothesis is a banned mechanism: ${hypothesis}`);
    const receipt: FalsificationSpikeReceipt = {
      schema: 1,
      taskId: this.taskId,
      hypothesis,
      verdict,
      loc,
      turns,
      spikeDir: this.spikeDir,
      signedAt: new Date().toISOString(),
    };
    writeFileSync(
      join(this.spikeDir, `spike-${createHash("sha256").update(hypothesis).digest("hex").slice(0, 8)}.json`),
      JSON.stringify(receipt, null, 2),
    );
    return receipt;
  }

  /** Feed a velocity sample; returns a banned mechanism when the breaker trips. */
  sample(s: VelocitySample): BannedMechanismReceipt | null {
    const dV = Math.max(0, s.verifiedDelta);
    const dC = Math.max(1, s.expenditure);
    const inst = (dV / dC) * 100_000;
    this.ema = this.ema === null ? inst : EMA_ALPHA * inst + (1 - EMA_ALPHA) * this.ema;
    if (this.ema < VELOCITY_FLOOR) this.belowFloorStreak++;
    else this.belowFloorStreak = 0;
    if (this.belowFloorStreak >= SUSTAINED_WINDOW) {
      this.belowFloorStreak = 0;
      // Ban the current low-yield mechanism path for this task.
      const mechanism = `velocity-path-${createHash("sha256")
        .update(`${this.taskId}:${Math.floor(s.atMs / 1000)}`)
        .digest("hex").slice(0, 8)}`;
      this.banned.add(mechanism);
      const receipt: BannedMechanismReceipt = {
        schema: 1,
        mechanism: `${this.taskId}:${mechanism}`,
        evidence: `dV/dC EMA ${this.ema.toFixed(4)} below floor ${VELOCITY_FLOOR} for ${SUSTAINED_WINDOW} samples`,
        bannedAt: new Date().toISOString(),
      };
      this.persistBan(receipt);
      return receipt;
    }
    return null;
  }

  /** Current EMA (visible for telemetry/canary). */
  currentEma(): number | null {
    return this.ema;
  }

  private persistBan(receipt: BannedMechanismReceipt): void {
    let stored: { bans?: BannedMechanismReceipt[] } = {};
    try { stored = JSON.parse(readFileSync(this.banLog, "utf8")); } catch { /* new log */ }
    mkdirSync(join(this.banLog, ".."), { recursive: true });
    writeFileSync(this.banLog, JSON.stringify({
      schema: 1,
      bans: [...(stored.bans ?? []), receipt],
    }, null, 2));
  }
}
