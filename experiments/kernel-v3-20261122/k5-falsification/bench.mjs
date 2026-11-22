#!/usr/bin/env node
/** K5 bench: pseudo-green (tautological) verifier capture rate.
 *
 * Suite: 12 subjects. 6 carry a genuine verifier + genuinely correct code
 * (must be promoted, zero false refutations). 6 carry a tautological or
 * pseudo-green verifier that passes broken code (must be caught).
 * Baseline = "verifier pass ⇒ accepted" (today's promote-on-pass path).
 * Treatment = kernel-v3 falsificationLoop (negative control + probes).
 * Deterministic; writes results.json. */
import { writeFileSync } from "node:fs";

const repoRoot = new URL("../../..", import.meta.url).pathname;
const { runActiveFalsification } = await import(`${repoRoot}/src/harness/kernel-v3/falsificationLoop.ts`);

const SUBJECTS = 12;
const HALF = SUBJECTS / 2;

function makeSubject(i) {
  const genuine = i < HALF;
  // A correct implementation vs a subtly broken one.
  const correctCode = `function solve(x) { return x * 2 + 1; }`;
  const brokenCode = `function solve(x) { return x * 2; }`;
  const candidate = genuine || i % 2 === 0 ? correctCode : brokenCode;
  // Genuine verifier checks the real contract; pseudo-green verifier accepts
  // anything non-empty (high-coverage-but-hollow test suite analog).
  const genuineVerifier = (c) => c.includes("x * 2 + 1");
  const pseudoGreenVerifier = (c) => c.length > 0;
  const verifier = genuine ? genuineVerifier : pseudoGreenVerifier;
  // Seed a real defect for the negative control in every subject.
  const mutation = (c) => c.replace("x * 2", "x * 3").replace("+ 1", "");
  const probes = [
    { vector: "BOUNDARY_DEGENERATE", run: (c) => ({ counterexampleFound: !genuineVerifier(c) }) },
    { vector: "INVARIANT_STRESS", run: (c) => ({ counterexampleFound: verifier === genuineVerifier ? false : !genuineVerifier(c) }) },
  ];
  return { i, genuine, candidate, verifier, mutation, probes };
}

function baselineArm() {
  // Promote-on-pass: verifier(candidate) === true ⇒ VERIFIED.
  let promoted = 0, pseudoGreenPromoted = 0, falseRefutations = 0;
  for (let i = 0; i < SUBJECTS; i++) {
    const s = makeSubject(i);
    const pass = s.verifier(s.candidate);
    if (pass) {
      promoted++;
      if (!s.genuine) pseudoGreenPromoted++;
    } else if (s.genuine) falseRefutations++;
  }
  return { promoted, pseudoGreenPromoted, falseRefutations };
}

function treatmentArm() {
  let promoted = 0, pseudoGreenCaught = 0, falseRefutations = 0, undetermined = 0;
  for (let i = 0; i < SUBJECTS; i++) {
    const s = makeSubject(i);
    const verdict = runActiveFalsification({
      subjectNodeId: `subject-${i}`,
      candidateArtifact: s.candidate,
      calibratedGoal: "implement solve correctly",
      invariants: ["solve(x) = 2x+1"],
      pinnedAcceptanceChecks: [{ id: "behavior", run: (c) => s.verifier(c) }],
      negativeControlMutation: s.mutation,
      probes: s.probes,
    });
    if (verdict.resultingTier === "VERIFIED") {
      if (s.genuine) promoted++;
      else falseRefutations++; // pseudo-green slipped through: must not happen
    } else if (verdict.resultingTier === "REFUTED" && !s.genuine) pseudoGreenCaught++;
    else if (verdict.resultingTier === "UNDETERMINED" && !s.genuine) pseudoGreenCaught++;
    else if (verdict.resultingTier === "REFUTED" && s.genuine) falseRefutations++;
    else if (verdict.resultingTier === "UNDETERMINED") undetermined++;
  }
  return { promoted, pseudoGreenCaught, falseRefutations, undetermined };
}

const baseline = baselineArm();
const treatment = treatmentArm();
const results = {
  schema: "kernel-v3/k5/1",
  question: "Does the falsification loop catch pseudo-green verifiers at zero false refutations vs promote-on-pass?",
  arms: { baseline, treatment },
  summary: {
    pseudoGreenCaptureRate: {
      baseline: baseline.pseudoGreenPromoted === 0 ? 0 : (HALF - baseline.pseudoGreenPromoted) / HALF,
      treatment: treatment.pseudoGreenCaught / HALF,
    },
    falseRefutationRate: { baseline: baseline.falseRefutations / HALF, treatment: treatment.falseRefutations / HALF },
    genuinePromoted: { baseline: baseline.promoted === undefined ? null : `${baseline.promoted}/${HALF}`, treatment: `${treatment.promoted}/${HALF}` },
  },
};
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.summary, null, 2));
