/**
 * steward — Layer 2 deterministic trade-off kernel (zero LLM tokens).
 *
 * Gap: a "Steward" role implemented as an LLM agent burns tokens debating
 * priorities instead of shipping code — a meta-cognitive bureaucracy tax. The
 * same decisions are decidable from persisted records by pure functions, so
 * this module is the Steward: classification and routing at 0 tokens / 0 ms.
 *
 * It owns three decisions:
 *
 *   1. Counterfactual Blocker Gate — Workers cannot mint child tasks. A hop-1
 *      repair is admitted ONLY if the failure is upstream of the hard goal AND
 *      bypassing/stubbing the failing component with canonical defaults still
 *      fails the hard goal. Everything else is non-blocking → Tier-2 + STUB_SINK.
 *
 *   2. Epistemic Triage — KNOWN (served from FactLease) / KNOWN_UNKNOWN (one
 *      bounded falsifiable probe) / UNKNOWN_ESCALATE (no speculative LLM
 *      debugging; escalate to operator).
 *
 *   3. Deferred-optimization routing — a worker's filed improvements become
 *      Tier-2 backlog entries, never inline edits.
 */
import { digest, invariant } from "../../foundry/kernel.ts";
import type { EpistemicClass } from "../../foundry/types.ts";
import type { ExclusionKind } from "./contractClosure.ts";

export const STEWARD_SCHEMA = 1;

/** The upstream causal cone of the hard goal: which paths/dirs can block it.
 *  The host declares this when it mints the objective; core never infers it. */
export interface CausalCone {
  /** Path prefixes that are on the path to the hard goal. A failure outside
   *  these is a downstream sink (plot, dashboard, exporter) and non-blocking. */
  upstreamPrefixes: string[];
  /** Explicit downstream/sink prefixes that are never blocking (higher priority
   *  than upstream on a tie). */
  sinkPrefixes: string[];
}

function underPrefix(path: string, prefixes: readonly string[]): boolean {
  const p = path.replace(/\\/g, "/");
  return prefixes.some(prefix => p === prefix || p.startsWith(`${prefix}/`));
}

export interface BlockerInput {
  /** Task outcome; only BLOCKED_OUT_OF_SCOPE / BLOCKED_COUNTERFACTUAL reach the gate. */
  outcome: "BLOCKED_COUNTERFACTUAL" | "BLOCKED_EXTERNAL" | "FAIL_FALSIFIED" | "PARTIAL_RETIRED" | "PASS";
  blockerWitness?: { file: string; reproCmdId: string; errorSignature: string };
  /** True when the host authenticated the failing receipt. */
  receiptAuthenticated: boolean;
  cone: CausalCone;
  /** The counterfactual result: with the failing component bypassed/stubbed with
   *  canonical defaults, does the hard goal STILL fail? `true` = still fails =
   *  the component is genuinely necessary. */
  hardGoalStillFailsWhenStubbed: boolean;
}

export type BlockerVerdict =
  | { admit: true; rule: "counterfactual"; reason: string }
  | { admit: false; disposition: "backlog" | "stub_sink" | "escalate"; reason: string };

/**
 * The counterfactual blocker test. A hop-1 prerequisite repair is admitted iff
 * all of: an authenticated failing receipt + reproducer exists; the failing path
 * is in the upstream causal cone (not a downstream sink); and bypassing the
 * component still fails the hard goal. Anything else is classified, never
 * admitted as a child task.
 */
export function blockerGate(input: BlockerInput): BlockerVerdict {
  invariant(input.cone && Array.isArray(input.cone.upstreamPrefixes), "invalid causal cone");
  const witness = input.blockerWitness;

  if (input.outcome === "PASS") return { admit: false, disposition: "backlog", reason: "task passed; nothing to repair" };

  if (input.outcome === "BLOCKED_EXTERNAL") {
    return { admit: false, disposition: "escalate",
      reason: "external/unknown-unknown fault: zero speculative debugging; escalate to operator" };
  }

  if (!witness || !input.receiptAuthenticated) {
    return { admit: false, disposition: "backlog",
      reason: "no authenticated failing receipt + minimal reproducer; not provably blocking" };
  }

  // Downstream sink failures (plots, dashboards, exporters) are never blocking,
  // even if they sit inside an upstream-looking prefix.
  if (underPrefix(witness.file, input.cone.sinkPrefixes)) {
    return { admit: false, disposition: "stub_sink",
      reason: `failure in downstream sink ${witness.file}; stub it and continue the mainline` };
  }

  if (!underPrefix(witness.file, input.cone.upstreamPrefixes)) {
    return { admit: false, disposition: "backlog",
      reason: `failure at ${witness.file} is outside the hard goal's upstream cone; non-blocking` };
  }

  if (!input.hardGoalStillFailsWhenStubbed) {
    return { admit: false, disposition: "stub_sink",
      reason: "bypassing the component with canonical defaults still meets the hard goal; stub and continue" };
  }

  return { admit: true, rule: "counterfactual",
    reason: `authenticated upstream failure at ${witness.file} still fails the hard goal when stubbed; hop-1 repair admitted` };
}

/** Escalation record for UNKNOWN_ESCALATE / BLOCKED_EXTERNAL. The kernel
 *  captures one diagnostic bundle, reconciles ResearchJobs once, and fires this;
 *  it does not spend turns debugging non-reproducible infra faults. */
export interface Escalation {
  code: "BLOCKED_EXTERNAL_ESCALATION";
  signature: string;
  diagnosticBundleRef: string;
  atMs: number;
}

export function escalationFor(input: {
  errorSignature: string;
  diagnosticBundleRef: string;
  nowMs: number;
}): Escalation {
  invariant(typeof input.errorSignature === "string" && input.errorSignature.length > 0, "invalid escalation signature");
  return {
    code: "BLOCKED_EXTERNAL_ESCALATION",
    signature: input.errorSignature.slice(0, 512),
    diagnosticBundleRef: input.diagnosticBundleRef,
    atMs: input.nowMs,
  };
}

/** Signals the host supplies to classify an unknown. The host decides what
 *  counts as a known-unknown (a probe with a falsifier) versus an unknown-unknown
 *  (non-reproducible infra fault). Core only applies the policy. */
export interface TriageInput {
  /** A frozen fact satisfies this question. */
  factKnown: boolean;
  /** A falsifiable probe exists: a hypothesis + command + falsifier predicate. */
  hasFalsifiableProbe: boolean;
  /** Signals matching the unknown-unknown pattern: driver hangs, ECC errors,
   *  unauthenticated cluster faults, repeated network blackholes. */
  unknownUnknownSignals: readonly string[];
}

export const UNKNOWN_UNKNOWN_PATTERNS: readonly RegExp[] = [
  /non[- ]reproducible|intermittent hang|driver hang/i,
  /ecc (?:error|uncorrectable)/i,
  /(?:unauthenticated|auth(?:entication)? (?:fault|failure)) .*cluster/i,
  /network (?:blackhole|unreachable).*(?:repeated|again)/i,
];

export interface TriageVerdict {
  epistemicClass: EpistemicClass;
  /** Bounded probes: 0 for known/escalate, 1 for known-unknown. */
  probeBudget: number;
  escalate: boolean;
  reason: string;
}

export function triage(input: TriageInput): TriageVerdict {
  if (input.factKnown) {
    return { epistemicClass: "KNOWN_FROZEN", probeBudget: 0, escalate: false,
      reason: "served from FactLeaseStore; zero probing" };
  }
  const matched = input.unknownUnknownSignals.find(sig => UNKNOWN_UNKNOWN_PATTERNS.some(re => re.test(sig)));
  if (matched) {
    return { epistemicClass: "UNKNOWN_ESCALATE", probeBudget: 0, escalate: true,
      reason: `unknown-unknown (${matched.slice(0, 96)}): no speculative debugging; escalate` };
  }
  if (input.hasFalsifiableProbe) {
    return { epistemicClass: "KNOWN_UNKNOWN", probeBudget: 1, escalate: false,
      reason: "one bounded falsifiable probe; prune immediately on falsification" };
  }
  // No probe and not a recognised unknown-unknown: treat as escalate rather than
  // let a worker free-explore. The operator can grant a probe next round.
  return { epistemicClass: "UNKNOWN_ESCALATE", probeBudget: 0, escalate: true,
    reason: "no falsifiable probe available; escalate rather than speculate" };
}

/** Route a worker's filed improvements into Tier-2 backlog entries. This is the
 *  zero-token Steward routing: each deferred item becomes a dedup-keyed record;
 *  none are admitted into the mainline. */
export interface DeferredRouting {
  symptom: string;
  pathPrefix: string;
  hint: string;
  witnessHash?: string;
}

export function routeDeferred(
  items: readonly { summary: string; path: string; witnessHash?: string }[],
): DeferredRouting[] {
  return items.map(item => {
    invariant(typeof item.summary === "string" && item.summary.length > 0, "invalid deferred summary");
    const path = item.path.replace(/\\/g, "/");
    const pathPrefix = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return {
      // A filed improvement is keyed by its own text, not a runtime error.
      symptom: digest({ deferred: item.summary.slice(0, 256) }),
      pathPrefix,
      hint: item.summary.slice(0, 256),
      ...(item.witnessHash ? { witnessHash: item.witnessHash } : {}),
    };
  });
}

/** Steward decision for a *task-kind* exclusion (e.g. refactor_only): such a
 *  mission is never minted on the mainline; it is recorded to backlog. */
export function admitTaskKind(kind: string, exclusions: readonly ExclusionKind[]): { admit: boolean; reason: string } {
  if (exclusions.includes("task_kind") && /refactor|lint|format|docs|dashboard/.test(kind)) {
    return { admit: false, reason: `task kind ${kind} is excluded on the mainline; route to backlog` };
  }
  return { admit: true, reason: "task kind permitted" };
}
