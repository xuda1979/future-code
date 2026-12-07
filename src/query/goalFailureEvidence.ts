/** Execution-local provenance for infrastructure blockers. A failed tool's ID
 * alone does not distinguish an unavailable executor from a failing unit test. */
export type GoalFailureReceipt = { id: string; kind: 'hardware' | 'network' | 'provider' };
interface Goal { goal: string; revision?: number; activeSteering?: string[]; state: string }
interface Message { type: string; origin?: unknown; message?: { content?: unknown } }
interface Call { id: string; name: string }
const MAX_RECEIPTS = 32;
const MAX_BLOCKS = 256;
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'EnterPlanMode']);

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
  private receipts: GoalFailureReceipt[] = [];

  forGoal(goal: Goal | null): GoalFailureReceipt[] {
    const scope = version(goal);
    if (scope !== this.scope || scope === null) { this.scope = scope; this.receipts = []; }
    return this.receipts.map(receipt => ({ ...receipt }));
  }

  record(goal: Goal | null, calls: readonly Call[], results: readonly Message[]): void {
    this.forGoal(goal);
    if (!this.scope || calls.length > MAX_BLOCKS || results.length > MAX_BLOCKS) return;
    const names = new Map<string, string>();
    const duplicates = new Set<string>();
    for (const call of calls) {
      if (names.has(call.id)) duplicates.add(call.id);
      if (typeof call.id === 'string' && call.id.length <= 256 && typeof call.name === 'string') names.set(call.id, call.name);
    }
    const counts = new Map<string, number>();
    const failed = new Map<string, GoalFailureReceipt['kind']>();
    for (const result of results) {
      if (result.type !== 'user' || result.origin !== undefined || !Array.isArray(result.message?.content) ||
        result.message.content.length > MAX_BLOCKS) continue;
      for (const block of result.message.content) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const id = block.tool_use_id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (block.is_error !== true) continue;
        const kind = infrastructureFailure(block.content);
        if (kind) failed.set(id, kind);
      }
    }
    for (const [id, kind] of failed) {
      const name = names.get(id);
      if (!name || QUESTION_TOOLS.has(name) || duplicates.has(id) || counts.get(id) !== 1 || this.receipts.some(receipt => receipt.id === id)) continue;
      this.receipts.push({ id, kind });
      if (this.receipts.length > MAX_RECEIPTS) this.receipts.shift();
    }
  }
}
