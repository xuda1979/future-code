import { gitActivity } from '../utils/shellActivity.ts';

/** Execution-local provenance for infrastructure blockers. A failed tool's ID
 * alone does not distinguish an unavailable executor from a failing unit test. */
export type GoalFailureReceipt = { id: string; kind: 'hardware' | 'network' | 'provider' };
interface Goal { goal: string; revision?: number; activeSteering?: string[]; state: string }
interface Message { type: string; origin?: unknown; toolUseResult?: unknown; message?: { content?: unknown } }
interface Call { id: string; name: string; input?: unknown }
type ObservedFailure = GoalFailureReceipt & { operation: string | null };
const MAX_RECEIPTS = 32;
const MAX_BLOCKS = 256;
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'EnterPlanMode']);
const GOAL_METADATA = /(?:^|[\s/\\"'])\.future-code[\\/](?:goals[\\/]|goal\.md|goal-autonomy\.json|goal-history\.jsonl|work-state\.json)/i;

function targetChange(call: Call): boolean {
  if (!call.input || GOAL_METADATA.test(JSON.stringify(call.input))) return false;
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(call.name)) return true;
  const command = call.name === 'Bash' && (call.input as { command?: unknown }).command;
  return typeof command === 'string' && (gitActivity(command) === 'deliver' ||
    /^\s*(?:cp|mv|rm|mkdir|touch|tee|install|patch)\b/.test(command) ||
    /^\s*(?:cat|echo|printf)\b[^\r\n]*\s>>?\s*(?!\s|&|$)/.test(command));
}

function finishedResult(content: unknown, raw: unknown): boolean {
  if (raw && typeof raw === 'object' &&
    ('backgroundTaskId' in raw && raw.backgroundTaskId || 'interrupted' in raw && raw.interrupted)) return false;
  return typeof content !== 'string' || !/Command (?:running in background|was manually backgrounded|exceeded .*and was moved to the background)/i.test(content);
}

/** Candidate evidence for review. A successful tool result proves the check
 * ran, while the operator or configured verifier decides what it establishes. */
function canVerifyOutcome(call: Call): boolean {
  if (!call.input || typeof call.input !== 'object' || GOAL_METADATA.test(JSON.stringify(call.input))) return false;
  if (call.name === 'Bash' || call.name === 'PowerShell') {
    const command = (call.input as { command?: unknown }).command;
    return typeof command === 'string' && !!command.trim() &&
      !/^\s*(?:echo|printf|true|sleep|pwd|ls|:)(?:\s|$)/i.test(command);
  }
  return ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'].includes(call.name) ||
    /^mcp__.+__(?:verify|validate|check|test|get|read|fetch|search|list)(?:_|$)/i.test(call.name);
}

function operationKey(call: Call): string | null {
  if (call.input === undefined) return null;
  const input = call.input as { command?: unknown } | undefined;
  const encoded = JSON.stringify([call.name, input?.command ?? input]);
  return encoded.length <= 16_384 ? encoded : null;
}

function infrastructureFailure(content: unknown): GoalFailureReceipt['kind'] | undefined {
  const detail = typeof content === 'string' ? content.slice(0, 8192) : '';
  if (/\b(?:ENOSPC|ENODEV|ENOMEM|EDQUOT|No space left on device|Disk quota exceeded|Input\/output error|No devices were found)\b/i.test(detail)) return 'hardware';
  if (/\b(?:ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|Could not resolve (?:host|hostname|proxy)|Connection refused|Network is unreachable|No route to host)\b/i.test(detail) ||
    /(?:^|\n)curl: \((?:5|6|7|28|35|56|60)\) /m.test(detail)) return 'network';
  if (/\b(?:model (?:API|provider)|inference API)\b[^\n]{0,120}\b(?:HTTP\s+(?:401|403|429|5\d\d)|service unavailable|rate limit(?:ed)?|invalid API key)\b/i.test(detail)) return 'provider';
}

function version(goal: Goal | null): string | null {
  return goal?.state === 'ACTIVE' ? JSON.stringify([goal.goal, goal.revision ?? 1, goal.activeSteering ?? []]) : null;
}

export class GoalFailureEvidence {
  private scope: string | null = null;
  private receipts: ObservedFailure[] = [];
  private verification: string[] = [];

  private setScope(goal: Goal | null): void {
    const scope = version(goal);
    if (scope === this.scope) return;
    this.scope = scope;
    this.receipts = [];
    this.verification = [];
  }

  forGoal(goal: Goal | null): GoalFailureReceipt[] {
    this.setScope(goal);
    return this.receipts.map(({ id, kind }) => ({ id, kind }));
  }

  verificationForGoal(goal: Goal | null): string[] {
    this.setScope(goal);
    return [...this.verification];
  }

  record(goal: Goal | null, calls: readonly Call[], results: readonly Message[]): void {
    this.setScope(goal);
    if (!this.scope || calls.length > MAX_BLOCKS || results.length > MAX_BLOCKS) return;
    const paired = new Map<string, Call>();
    const duplicates = new Set<string>();
    for (const call of calls) {
      if (paired.has(call.id)) duplicates.add(call.id);
      if (typeof call.id === 'string' && call.id.length <= 256 && typeof call.name === 'string') paired.set(call.id, call);
    }
    const counts = new Map<string, number>();
    const failed = new Map<string, GoalFailureReceipt['kind']>();
    const checked = new Set<string>();
    const edited = new Set<string>();
    const succeeded = new Map<string, string>();
    for (const result of results) {
      if (result.type !== 'user' || result.origin !== undefined || !Array.isArray(result.message?.content) ||
        result.message.content.length > MAX_BLOCKS) continue;
      for (const block of result.message.content) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const id = block.tool_use_id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (block.is_error === true) {
          const kind = infrastructureFailure(block.content);
          if (kind) failed.set(id, kind);
        } else {
          const call = paired.get(id);
          if (call && targetChange(call)) edited.add(id);
          if (call && finishedResult(block.content, result.toolUseResult)) {
            const operation = operationKey(call);
            if (operation !== null) succeeded.set(id, operation);
            if (!edited.has(id) && canVerifyOutcome(call)) checked.add(id);
          }
        }
      }
    }
    const uniqueResult = (id: string) => !duplicates.has(id) && counts.get(id) === 1;
    const restored = new Set([...succeeded].filter(([id]) => uniqueResult(id)).map(([, operation]) => operation));
    if (restored.size) this.receipts = this.receipts.filter(receipt => receipt.operation === null || !restored.has(receipt.operation));
    for (const [id, kind] of failed) {
      const call = paired.get(id);
      if (!call || QUESTION_TOOLS.has(call.name) || !uniqueResult(id) || this.receipts.some(receipt => receipt.id === id)) continue;
      const operation = operationKey(call);
      if (operation !== null && restored.has(operation)) continue;
      this.receipts.push({ id, kind, operation });
      if (this.receipts.length > MAX_RECEIPTS) this.receipts.shift();
    }
    if ([...edited].some(uniqueResult)) {
      // Calls in a batch can overlap. Take a fresh check after a source write.
      this.verification = [];
      return;
    }
    for (const id of checked) {
      if (!uniqueResult(id) || this.verification.includes(id)) continue;
      this.verification.push(id);
      if (this.verification.length > MAX_RECEIPTS) this.verification.shift();
    }
  }
}
