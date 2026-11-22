/** FC-Kernel v3 Stage 7: continuous falsification with negative-control
 * verification.
 *
 * VERIFIED promotion requires: independent verifier PASS **and** a negative
 * control that proves the verifier is not tautological (a seeded defect must
 * be rejected). Any probe counterexample is a one-vote veto → REFUTED, and
 * the failure-mode digest is written to the negative-knowledge record so
 * later cycles cannot repeat it. Zero worker chain-of-thought enters the
 * verdict path: the caller supplies only contract, invariants, artifact and
 * pinned checks. */
import { canonical, digest, invariant } from "../foundry/kernel.ts";

export type ProbeVector = "BOUNDARY_DEGENERATE" | "INVARIANT_STRESS" | "COUNTEREXAMPLE_SEARCH";

export interface FalsificationRequest {
  subjectNodeId: string;
  candidateArtifact: string;
  calibratedGoal: string;
  invariants: string[];
  pinnedAcceptanceChecks: Array<{ id: string; run: (candidate: string) => boolean }>;
  /** Mutates the candidate; the verifier must REJECT the mutant. */
  negativeControlMutation: (candidate: string) => string;
  probes: Array<{ vector: ProbeVector; run: (candidate: string) => { counterexampleFound: boolean; detail?: string } }>;
}

export interface FalsificationVerdict {
  subjectNodeId: string;
  independentVerifierPass: boolean;
  negativeControlRejectedBroken: boolean;
  probeResults: Array<{ vector: ProbeVector; counterexampleFound: boolean; detail?: string }>;
  resultingTier: "VERIFIED" | "REFUTED" | "HIGH_CONF_PENDING" | "UNDETERMINED";
  refutationRecordPtr: string | null;
  negativeKnowledgeDigest: string | null;
}

export interface NegativeKnowledgeRecord {
  digest: string;
  subjectNodeId: string;
  failureMode: string;
  probeVector: ProbeVector | "NEGATIVE_CONTROL";
  at: number;
}

/** In-memory negative-knowledge index; the durable store version lands with
 * the wiring arc. Kept module-local per process. */
const negativeKnowledge = new Map<string, NegativeKnowledgeRecord>();

export function knownNegative(subjectNodeId: string): NegativeKnowledgeRecord | null {
  return negativeKnowledge.get(subjectNodeId) ?? null;
}

export function runActiveFalsification(req: FalsificationRequest): FalsificationVerdict {
  invariant(req.pinnedAcceptanceChecks.length > 0, "at least one pinned acceptance check");
  invariant(typeof req.candidateArtifact === "string" && req.candidateArtifact.length > 0, "candidate artifact required");
  invariant(typeof req.negativeControlMutation === "function", "negative control mutation required");
  for (const invariantText of req.invariants) invariant(typeof invariantText === "string" && invariantText.length > 0, "invalid invariant");

  // 1. Independent verifier pass on the pristine candidate.
  const independentVerifierPass = req.pinnedAcceptanceChecks.every(check => {
    invariant(typeof check.id === "string" && check.id.length > 0, "invalid check id");
    return check.run(req.candidateArtifact) === true;
  });

  // 2. Negative control: mutate, then the same checks MUST reject the mutant.
  const mutant = req.negativeControlMutation(req.candidateArtifact);
  const mutantRejected = req.pinnedAcceptanceChecks.some(check => check.run(mutant) === false);
  const negativeControlRejectedBroken = mutant !== req.candidateArtifact && mutantRejected;
  if (!negativeControlRejectedBroken) {
    // Either the mutation was a no-op (control never ran) or no check
    // distinguished the seeded defect (tautology). Both block promotion.
    const failureMode = mutant === req.candidateArtifact
      ? "negative control was a no-op; control never exercised the verifier"
      : "verifier accepted a known-broken mutant (tautology)";
    const record: NegativeKnowledgeRecord = {
      digest: digest({ subject: req.subjectNodeId, mode: mutant === req.candidateArtifact ? "no-op-negative-control" : "tautological-verifier", goal: req.calibratedGoal }),
      subjectNodeId: req.subjectNodeId, failureMode, probeVector: "NEGATIVE_CONTROL", at: Date.now(),
    };
    negativeKnowledge.set(req.subjectNodeId, record);
    return { subjectNodeId: req.subjectNodeId, independentVerifierPass, negativeControlRejectedBroken: false,
      probeResults: [], resultingTier: "UNDETERMINED", refutationRecordPtr: canonical(record), negativeKnowledgeDigest: record.digest };
  }

  // 3. Adversarial probes (zero chain-of-thought: probes see only the candidate).
  const probeResults: FalsificationVerdict["probeResults"] = [];
  let counterexample = false;
  for (const probe of req.probes) {
    invariant(["BOUNDARY_DEGENERATE", "INVARIANT_STRESS", "COUNTEREXAMPLE_SEARCH"].includes(probe.vector), "invalid probe vector");
    const result = probe.run(req.candidateArtifact);
    probeResults.push({ vector: probe.vector, counterexampleFound: result.counterexampleFound === true, detail: result.detail });
    if (result.counterexampleFound === true) counterexample = true;
  }

  // 4. Promotion / one-vote veto.
  if (counterexample) {
    const failing = probeResults.find(p => p.counterexampleFound)!;
    const record: NegativeKnowledgeRecord = {
      digest: digest({ subject: req.subjectNodeId, mode: "refuted", vector: failing.vector, goal: req.calibratedGoal }),
      subjectNodeId: req.subjectNodeId, failureMode: failing.detail ?? "counterexample found", probeVector: failing.vector, at: Date.now(),
    };
    negativeKnowledge.set(req.subjectNodeId, record);
    return { subjectNodeId: req.subjectNodeId, independentVerifierPass, negativeControlRejectedBroken,
      probeResults, resultingTier: "REFUTED", refutationRecordPtr: canonical(record), negativeKnowledgeDigest: record.digest };
  }
  if (independentVerifierPass && negativeControlRejectedBroken && probeResults.every(p => !p.counterexampleFound)) {
    return { subjectNodeId: req.subjectNodeId, independentVerifierPass: true, negativeControlRejectedBroken: true,
      probeResults, resultingTier: "VERIFIED", refutationRecordPtr: null, negativeKnowledgeDigest: null };
  }
  return { subjectNodeId: req.subjectNodeId, independentVerifierPass, negativeControlRejectedBroken,
    probeResults, resultingTier: "HIGH_CONF_PENDING", refutationRecordPtr: null, negativeKnowledgeDigest: null };
}
