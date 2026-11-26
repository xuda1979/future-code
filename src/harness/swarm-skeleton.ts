/**
 * skeleton_swarm — Phase-0 architect contracts + parallel worktree execution.
 *
 * Long multi-module tasks serialize because interface decisions and module
 * implementations are coupled. This mechanism splits them:
 *
 *  PHASE-0 (architect pass): one bounded pass over the task's module graph
 *  that emits per-module contracts (contracts/<module>.contract.json) and
 *  fixture skeletons (fixtures/<module>/). Contracts carry the cross-module
 *  interface signatures; fixtures carry acceptance placeholders. The pass
 *  is charged to the task's token budget (typically <6% of planned turns).
 *
 *  EXECUTION: worker modules execute SIMULTANEOUSLY in separate worktrees
 *  against the mock contracts — not sequentially against each other's
 *  real interfaces — so rho_serial collapses on multi-module workloads.
 *  The kernel holds the contract registry read-only for the duration
 *  (contract edits route through raise_interface_fault, never silently).
 *
 *  raise_interface_fault: when a worker cannot satisfy a locked contract
 *  (interface needs to change), it raises a typed interrupt instead of
 *  improvising around it; the architect pass re-runs for that module only.
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { InterfaceFault } from "./long-horizon-types.ts";

export const CONTRACTS_DIR = "contracts";
export const FIXTURES_DIR = "fixtures";
/** Phase-0 must stay a small fraction of the planned budget. */
export const PHASE0_TURN_FRACTION = 0.06;

export interface ModuleContract {
  schema: 1;
  module: string;
  /** Interface signatures this module promises its dependents. */
  exports: Record<string, { signature: string; deterministic?: boolean }>;
  /** Interface signatures this module consumes from others. */
  imports: Record<string, { from: string; signature: string }>;
  /** Acceptance fixture names the module must satisfy. */
  fixtures: string[];
  lockedAt: string;
}

/** Raised when a locked contract is unsatisfiable; typed, never silent. */
export class InterfaceFaultError extends Error {
  readonly fault: InterfaceFault;
  constructor(contractId: string, reason: string) {
    super(`RAISE_INTERFACE_FAULT: ${contractId}: ${reason}`);
    this.name = "InterfaceFaultError";
    this.fault = {
      schema: 1,
      kind: "raise_interface_fault",
      contractId,
      reason,
      raisedAt: new Date().toISOString(),
    };
  }
}

/** Kernel-guarded contract registry: read-only during parallel execution. */
export class ContractRegistry {
  readonly workdir: string;
  private contracts = new Map<string, ModuleContract>();
  private locked = false;
  private lockPath: string;

  constructor(workdir: string) {
    this.workdir = workdir;
    this.lockPath = join(workdir, CONTRACTS_DIR, ".registry.lock");
    const dir = join(workdir, CONTRACTS_DIR);
    if (existsSync(dir)) {
      // load existing contracts (persisted from a prior phase-0 pass)
      for (const name of Object.keys(readJsonSafe(join(dir, "index.json"), { modules: [] }) as { modules: string[] }).modules ?? []) {
        const contract = readJsonSafe(join(dir, `${name}.contract.json`), null) as ModuleContract | null;
        if (contract?.schema === 1) this.contracts.set(contract.module, contract);
      }
    }
    this.locked = existsSync(this.lockPath);
  }

  /** Phase-0 architect pass emits one contract per module, then locks. */
  emit(contract: ModuleContract): void {
    if (this.locked) throw new InterfaceFaultError(`${CONTRACTS_DIR}/${contract.module}.contract.json`,
      "registry locked for parallel execution; raise an interface fault instead of editing contracts");
    const dir = join(this.workdir, CONTRACTS_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${contract.module}.contract.json`), JSON.stringify(contract, null, 2));
    this.contracts.set(contract.module, contract);
  }

  /** Emit a fixture skeleton for a module's acceptance placeholders. */
  emitFixture(module: string, fixture: string, content: string): void {
    if (this.locked) throw new InterfaceFaultError(`${FIXTURES_DIR}/${module}/${fixture}`,
      "registry locked; fixtures are read-only during parallel execution");
    const dir = join(this.workdir, FIXTURES_DIR, module);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fixture), content);
  }

  /** Lock the registry read-only for the parallel execution phase. */
  lock(): void {
    mkdirSync(join(this.workdir, CONTRACTS_DIR), { recursive: true });
    writeFileSync(this.lockPath, JSON.stringify({
      schema: 1,
      digest: this.digest(),
      lockedAt: new Date().toISOString(),
    }));
    this.locked = true;
  }

  /** Unlock (architect re-pass after a resolved interface fault). */
  unlock(): void {
    if (existsSync(this.lockPath)) writeFileSync(this.lockPath, "");
    this.locked = false;
  }

  isLocked(): boolean {
    return this.locked;
  }

  get(module: string): ModuleContract | undefined {
    return this.contracts.get(module);
  }

  modules(): string[] {
    return [...this.contracts.keys()];
  }

  /** Content digest over all contracts (tamper-evident lock). */
  digest(): string {
    const payload = [...this.contracts.values()].map(c => JSON.stringify(c)).sort().join("\n");
    return createHash("sha256").update(payload).digest("hex");
  }

  /**
   * Validate a module's implementation against its locked contract.
   * Throws InterfaceFaultError when the implementation cannot satisfy it.
   */
  validate(module: string, readModuleSource: (path: string) => string): void {
    const contract = this.contracts.get(module);
    if (!contract) return;
    for (const [name, decl] of Object.entries(contract.exports)) {
      const pattern = decl.signature;
      let found = false;
      for (const file of this.moduleFiles(module)) {
        try {
          if (new RegExp(pattern).test(readModuleSource(file))) { found = true; break; }
        } catch { /* missing file */ }
      }
      if (!found) throw new InterfaceFaultError(
        `${CONTRACTS_DIR}/${module}.contract.json`,
        `export ${name} (signature /${pattern}/) is not implemented in ${module}`);
    }
  }

  private moduleFiles(module: string): string[] {
    const dir = join(this.workdir, "src", module);
    if (!existsSync(dir)) return [];
    const idx = readJsonSafe(join(this.workdir, CONTRACTS_DIR, "index.json"), { files: {} }) as { files?: Record<string, string[]> };
    return idx.files?.[module] ?? [join("src", module, "index.ts")];
  }
}

function readJsonSafe(path: string, fallback: unknown): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

/**
 * Phase-0 budget: the architect pass must stay within a small fraction of
 * the task's planned turns; the remainder is the parallel execution budget.
 */
export function phase0Budget(plannedTurns: number): number {
  return Math.max(1, Math.floor(plannedTurns * PHASE0_TURN_FRACTION));
}
