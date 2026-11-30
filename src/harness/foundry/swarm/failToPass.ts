import { digest, invariant } from "../kernel.ts";
import type { PinnedCommand } from "../types.ts";
import type { CheckReport } from "./verification.ts";

export type WitnessKind = "behavior" | "declared_compile_or_elaboration_witness" | "compile_to_runtime_witness";
export interface FailToPassSpec {
  kind: WitnessKind;
  target: string;
  diagnostic?: { phase: "compile" | "elaboration"; path: string; symbol: string };
  runtimeAssertion?: string;
  overlay?: { target: string; fixture: string }[];
}
type Diagnostic = NonNullable<FailToPassSpec["diagnostic"]> & { code: string };
export interface RedWitness {
  schema: 1;
  base: string;
  input: string;
  report: string;
  exitCode: number;
  diagnostic: Diagnostic | null;
  overlay?: string;
}
const marker = "F2P ";
const isLabel = (value: unknown): value is string => typeof value === "string" &&
  value.trim() === value && value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value);
export function validateWitness(spec: FailToPassSpec): void {
  invariant(["behavior", "declared_compile_or_elaboration_witness", "compile_to_runtime_witness"].includes(spec.kind) &&
    isLabel(spec.target), "invalid fail-to-pass witness kind or target");
  if (spec.kind === "behavior") {
    invariant(spec.diagnostic === undefined && spec.runtimeAssertion === undefined, "behavior witness uses the target assertion");
    return;
  }
  invariant(spec.diagnostic && ["compile", "elaboration"].includes(spec.diagnostic.phase) &&
    isLabel(spec.diagnostic.path) && isLabel(spec.diagnostic.symbol), "invalid compile witness target");
  if (spec.kind === "compile_to_runtime_witness") invariant(isLabel(spec.runtimeAssertion), "hybrid witness requires a runtime assertion");
  else invariant(spec.runtimeAssertion === undefined, "static witness cannot substitute for a runtime assertion");
}

export function witnessInput(spec: FailToPassSpec, command: PinnedCommand): string {
  const names = ["PATH", ...(command.envAllow ?? [])];
  return digest({ spec, command, os: process.platform, arch: process.arch,
    environment: Object.fromEntries(names.map(name => [name, process.env[name] ?? null])) });
}

export function readWitness(report: CheckReport): {
  build?: { target: string; verdict: "PASS" | "FAIL"; diagnostic?: Diagnostic };
  runtime?: { assertion: string; verdict: "PASS" | "FAIL"; executed: boolean };
} | null {
  const lines = report.stdout.split(/\r?\n/).filter(line => line.startsWith(marker));
  if (lines.length !== 1 || lines[0].length > 2048) return null;
  try {
    const value = JSON.parse(lines[0].slice(marker.length));
    if (value?.schema === 1) return value;
  } catch { /* Invalid transcript cannot provide evidence. */ }
  return null;
}

function assertionMatches(result: ReturnType<typeof readWitness>, assertion: string, verdict: "PASS" | "FAIL") {
  return result?.runtime?.assertion === assertion && result.runtime.verdict === verdict && result.runtime.executed === true;
}

export function redDiagnostic(spec: FailToPassSpec, report: CheckReport): Diagnostic | null | undefined {
  if (!report.sourceUnchanged || report.error || report.code === null || report.code <= 0) return undefined;
  const result = readWitness(report);
  if (spec.kind === "behavior") return assertionMatches(result, spec.target, "FAIL") ? null : undefined;
  const value = result?.build?.diagnostic;
  if (result?.build?.target !== spec.target || result.build.verdict !== "FAIL" || !value ||
      value.phase !== spec.diagnostic!.phase || value.path !== spec.diagnostic!.path ||
      value.symbol !== spec.diagnostic!.symbol || !isLabel(value.code)) return undefined;
  return { phase: value.phase, path: value.path, symbol: value.symbol, code: value.code };
}

export function sealsRed(spec: FailToPassSpec, report: CheckReport, lock: RedWitness): boolean {
  const diagnostic = redDiagnostic(spec, report);
  return diagnostic !== undefined && report.code === lock.exitCode && digest(diagnostic) === digest(lock.diagnostic);
}

export function provesGreen(spec: FailToPassSpec, report: CheckReport): boolean {
  if (!report.sourceUnchanged || report.error || report.code !== 0) return false;
  const value = readWitness(report);
  if (spec.kind === "behavior") return assertionMatches(value, spec.target, "PASS");
  if (value?.build?.target !== spec.target || value.build.verdict !== "PASS") return false;
  return spec.kind !== "compile_to_runtime_witness" || assertionMatches(value, spec.runtimeAssertion!, "PASS");
}
