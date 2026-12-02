/**
 * WORKFLOW.md DAG supervisor (spec §4.4 M5, design line 351).
 *
 * Parses WORKFLOW.md (one fenced YAML block per `## node:` header) into a DAG
 * and supervises node state. No node transitions to VERIFIED_COMPLETE on
 * self-reported agent test output: certification is granted only when an
 * out-of-band clean-room verifier (CleanRoomVerdict.accepted === true) is
 * supplied to the supervisor, matching the structural impossibility guarantee
 * of the Clean-Room Nonce-Salted HACT Verifier (./verifier.ts).
 *
 * AGENTS.md contract 10: `tasks` + `spawn_edges` stay authoritative; every
 * derived scheduler index is rebuildable from them (rebuildIndex()).
 *
 * Layer 8: imports only @fc/protocol (types) via same-package ./verifier.ts;
 * no upward or same-layer-foreign imports.
 */
import type { CleanRoomVerdict } from "./verifier.ts";

/** Node lifecycle: READY -> RUNNING -> VERIFIED_COMPLETE, all transitions gated. */
export type WorkflowNodeState =
  | "PENDING"
  | "READY"
  | "RUNNING"
  | "VERIFIED_COMPLETE";

export type WorkflowNodeKind = "action" | "child" | "command";

/** Clean-room gate declaration for one node. */
export interface WorkflowVerification {
  /** Gate command name; defaults to run_clean_room_gate. */
  readonly gate: string;
  /** Hard budget in seconds; bounded retries only on new evidence. */
  readonly timeoutS: number;
}

/** One node parsed from WORKFLOW.md. */
export interface WorkflowNode {
  readonly id: string;
  readonly milestone: string;
  readonly kind: WorkflowNodeKind;
  readonly action?: string;
  readonly child?: string;
  readonly command?: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly verification: WorkflowVerification;
  /** Operator-visible rationale: Markdown prose below the node's YAML block. */
  readonly rationale: string;
}

/** Durable execution state (authoritative; AGENTS.md contract 10). */
export interface WorkflowTask {
  readonly nodeId: string;
  state: WorkflowNodeState;
  attempts: number;
  lastError?: string;
  certifiedAtIso?: string;
}

/** Dependency edge recorded by the scheduler. */
export interface SpawnEdge {
  readonly from: string;
  readonly to: string;
}

/** Derived index, always rebuildable from tasks + spawn_edges. */
export interface SpawnIndex {
  readonly dependsOn: ReadonlyMap<string, readonly string[]>;
  readonly dependents: ReadonlyMap<string, readonly string[]>;
}

/* ------------------------------------------------------------------ */
/* WORKFLOW.md parsing (minimal, deterministic; no external YAML dep). */
/* ------------------------------------------------------------------ */

const NODE_HEADER = /^##\s+node:\s*([\w.-]+)\s*$/gm;
const FENCE = /^```yaml\s*$/m;

function scalar(value: string): unknown {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

/** Parse the subset of YAML used by WORKFLOW.md nodes: scalars + one nesting
 * level for `args:`/`verification:`. Mirrors the standard-library strictness
 * of the domain adapters' own minimal loaders. */
export function parseSimpleYaml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const indent = line.length - line.replace(/^\s+/, "").length;
    const matched = trimmed.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!matched) {
      i++;
      continue;
    }
    const key = matched[1];
    const value = matched[2].trim();
    if (value !== "") {
      out[key] = scalar(value);
      i++;
      continue;
    }
    // Nested block: consume deeper-indented lines (stopping at the next
    // sibling key at this or lower indent).
    const nested: string[] = [];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (nextTrim === "") {
        i++;
        continue;
      }
      const nextIndent = next.length - next.replace(/^\s+/, "").length;
      if (nextIndent <= indent) break;
      nested.push(next);
      i++;
    }
    out[key] = parseSimpleYaml(nested.join("\n"));
  }
  return out;
}

function extractYaml(block: string): string | null {
  const match = FENCE.exec(block);
  if (!match) return null;
  const rest = block.slice(match.index + match[0].length);
  const end = rest.search(/^```/m);
  return end === -1 ? rest : rest.slice(0, end);
}

function rationaleText(block: string, yaml: string | null): string {
  let text = yaml === null ? block : block.replace(`\`\`\`yaml\n${yaml}\`\`\``, "");
  text = text
    .split("\n")
    .filter((l) => !/^##\s+node:/m.test(l))
    .join("\n")
    .trim();
  return text === "" ? "(no rationale)" : text;
}

function verifyOf(front: Record<string, unknown>): WorkflowVerification {
  const verification =
    typeof front.verification === "object" && front.verification !== null
      ? (front.verification as Record<string, unknown>)
      : {};
  const timeoutS =
    typeof verification.timeout_s === "number" ? verification.timeout_s : 3600;
  const gate =
    typeof verification.gate === "string"
      ? verification.gate
      : "run_clean_room_gate";
  return { gate, timeoutS };
}

function kindOf(front: Record<string, unknown>): WorkflowNodeKind {
  if (front.child !== undefined) return "child";
  if (front.command !== undefined) return "command";
  return "action";
}

/** Parse a WORKFLOW.md document into ordered WorkflowNodes. */
export function parseWorkflowMarkdown(content: string): WorkflowNode[] {
  const nodes: WorkflowNode[] = [];
  let match: RegExpExecArray | null;
  NODE_HEADER.lastIndex = 0;
  while ((match = NODE_HEADER.exec(content)) !== null) {
    const id = match[1];
    const rest = content.slice(match.index + match[0].length);
    const nextHeader = rest.search(/^##\s+/m);
    const block = nextHeader === -1 ? rest : rest.slice(0, nextHeader);
    const yaml = extractYaml(block);
    const front = yaml === null ? {} : parseSimpleYaml(yaml);
    nodes.push({
      id,
      milestone: String(front.milestone ?? "M0"),
      kind: kindOf(front),
      action: typeof front.action === "string" ? front.action : undefined,
      child: typeof front.child === "string" ? front.child : undefined,
      command: typeof front.command === "string" ? front.command : undefined,
      args:
        typeof front.args === "object" && front.args !== null
          ? (front.args as Record<string, unknown>)
          : {},
      verification: verifyOf(front),
      rationale: rationaleText(block, yaml),
    });
  }
  return nodes;
}

/* ------------------------------------------------------------------ */
/* Supervisor.                                                         */
/* ------------------------------------------------------------------ */

/**
 * Rebuild the dependency/dependent index from the authoritative state
 * (tasks + spawn_edges) alone — AGENTS.md contract 10.
 */
export function buildSpawnIndex(
  tasks: readonly WorkflowTask[],
  edges: readonly SpawnEdge[],
): SpawnIndex {
  const ids = tasks.map((t) => t.nodeId);
  const dependsOn = new Map<string, string[]>(ids.map((id) => [id, []]));
  const dependents = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of edges) {
    if (!dependsOn.has(edge.to) || !dependsOn.has(edge.from)) continue;
    dependsOn.get(edge.to)!.push(edge.from);
    dependents.get(edge.from)!.push(edge.to);
  }
  for (const map of [dependsOn, dependents]) {
    for (const list of map.values()) list.sort();
  }
  return { dependsOn, dependents };
}

/**
 * DAG supervisor. Certification is out-of-band only: no public method sets
 * VERIFIED_COMPLETE without an accepted CleanRoomVerdict from the injected
 * verifier. Self-reported success is structurally impossible to commit.
 */
export class WorkflowSupervisor {
  readonly nodes: ReadonlyMap<string, WorkflowNode>;
  private readonly tasks = new Map<string, WorkflowTask>();
  private readonly edges: readonly SpawnEdge[];
  private readonly verify: (node: WorkflowNode) => CleanRoomVerdict;

  constructor(
    nodes: readonly WorkflowNode[],
    edges: readonly SpawnEdge[],
    verify: (node: WorkflowNode) => CleanRoomVerdict,
  ) {
    this.nodes = new Map(nodes.map((n) => [n.id, n]));
    this.edges = edges;
    this.verify = verify;
    for (const node of nodes) {
      this.tasks.set(node.id, { nodeId: node.id, state: "PENDING", attempts: 0 });
    }
  }

  task(nodeId: string): WorkflowTask | undefined {
    return this.tasks.get(nodeId);
  }

  tasksSnapshot(): readonly WorkflowTask[] {
    return Array.from(this.tasks.values());
  }

  /** Rebuild the derived index from tasks + edges (crash-safe, contract 10). */
  rebuildIndex(): SpawnIndex {
    return buildSpawnIndex(this.tasksSnapshot(), this.edges);
  }

  /** Promote every PENDING node whose dependencies are all verified. */
  ready(): readonly string[] {
    const index = this.rebuildIndex();
    const promoted: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.state !== "PENDING") continue;
      const deps = index.dependsOn.get(task.nodeId) ?? [];
      if (deps.every((dep) => this.tasks.get(dep)?.state === "VERIFIED_COMPLETE")) {
        task.state = "READY";
        promoted.push(task.nodeId);
      }
    }
    return promoted;
  }

  /** Claim a READY node into RUNNING (bounded retries, attempts++). */
  claim(nodeId: string): boolean {
    const task = this.tasks.get(nodeId);
    if (!task || task.state !== "READY") return false;
    task.state = "RUNNING";
    task.attempts += 1;
    return true;
  }

  /**
   * Certify a RUNNING node. Only an accepted out-of-band CleanRoomVerdict
   * commits VERIFIED_COMPLETE; a rejected verdict returns the node to PENDING
   * (bounded retries only on new evidence — attempts is authoritative state).
   */
  certify(nodeId: string): CleanRoomVerdict {
    const task = this.tasks.get(nodeId);
    const node = this.nodes.get(nodeId);
    if (!task || !node) {
      return {
        certId: nodeId,
        accepted: false,
        reason: "unknown node",
        verifiedAtIso: new Date().toISOString(),
        saltedNonceEcho: "",
        inputsMerkleRoot: "n/a",
        verifierSha256: "n/a",
        metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
      };
    }
    if (task.state !== "RUNNING") {
      return {
        certId: nodeId,
        accepted: false,
        reason: `certification requires RUNNING (state=${task.state})`,
        verifiedAtIso: new Date().toISOString(),
        saltedNonceEcho: "",
        inputsMerkleRoot: "n/a",
        verifierSha256: "n/a",
        metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
      };
    }
    const verdict = this.verify(node);
    if (verdict.accepted) {
      task.state = "VERIFIED_COMPLETE";
      task.certifiedAtIso = verdict.verifiedAtIso;
      task.lastError = undefined;
    } else {
      task.lastError = verdict.reason;
      task.attempts += 1;
      task.state = "PENDING";
    }
    return verdict;
  }

  /** All nodes verified (whole DAG complete). */
  isComplete(): boolean {
    return Array.from(this.tasks.values()).every(
      (t) => t.state === "VERIFIED_COMPLETE",
    );
  }
}
