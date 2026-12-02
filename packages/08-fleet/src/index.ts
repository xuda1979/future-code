/**
 * @fc/fleet (Layer 08) — WORKFLOW.md DAG supervisor, Leaderless Cohort,
 * Clean-Room Nonce-Salted HACT Verifier, SLO Evaluator, fc-gardener
 * (spec §4 M5, FIX-7). Highest dependency layer; adapters depend on it.
 */
export type {
  CleanRoomVerdict,
  CleanRoomSpec,
  CleanRoomRunResult,
  VerifierMetrics,
} from "./verifier.ts";
export {
  sha256Hex,
  createSaltedNonce,
  inputsMerkleRoot,
  certificateContentForHmac,
  hmacForCertificate,
  verifyHactCertificate,
  runCleanRoomGate,
} from "./verifier.ts";

export type {
  WorkflowNodeState,
  WorkflowNodeKind,
  WorkflowVerification,
  WorkflowNode,
  WorkflowTask,
  SpawnEdge,
  SpawnIndex,
} from "./workflow.ts";
export {
  parseSimpleYaml,
  parseWorkflowMarkdown,
  buildSpawnIndex,
  WorkflowSupervisor,
} from "./workflow.ts";

export type {
  SloBudget,
  SloSample,
  SloReport,
  CleanlinessProbe,
  CleanlinessGrade,
} from "./slo.ts";
export { percentile, evaluateSlos, gradeCleanliness } from "./slo.ts";

export type { RsiTaskSpec, RsiLoopPlan } from "./rsi.ts";
export { buildRsiLoopPlan, rsiIterationAccepted } from "./rsi.ts";

export type {
  LatencyProbe,
  GardenerRowInput,
  ScoreRow,
} from "./gardener.ts";
export {
  gradeRow,
  renderQualityScoreTable,
  gardenerCleanupPass,
} from "./gardener.ts";
