import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

const MAX_ENTRIES = 16
const MAX_FAILURE_BYTES = 200
const MAX_ARGS_SUMMARY = 120
const MAX_FILE_BYTES = 256 * 1024
const MAX_INTERCEPTED_IDS = 64
const MAX_BLOCKS = 256
const BASH_TOOL = 'Bash'

export interface LedgerGoal {
  goal: string
  revision?: number
  activeSteering?: string[]
  state: string
}

export interface LedgerAttempt {
  id?: string
  name?: string
  input?: unknown
}

export interface LedgerResult {
  tool_use_id?: string
  is_error?: boolean
  content?: unknown
}

interface Entry {
  fingerprint: string
  tool: string
  argsSummary: string
  failure: string
  epoch: number
  at: number
}

function scopeOf(goal: LedgerGoal | null): string | null {
  if (!goal || goal.state !== 'ACTIVE') return null
  return JSON.stringify([goal.goal, goal.revision ?? 1, goal.activeSteering ?? []])
}

function fingerprintOf(toolName: string, args: unknown): string {
  return createHash('sha256')
    .update(`${toolName}:${JSON.stringify(args ?? null)}`)
    .digest('hex')
    .slice(0, 16)
}

function truncateBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

interface Receipt {
  id: string
  isError: boolean
  content: unknown
}

/** Accepts both flat tool_result blocks and the user-message envelope the
 * query loop passes at end of turn ({type:'user', message:{content:[...]}}),
 * mirroring goalFailureEvidence's parsing (origin-carrying messages skip). */
function extractReceipts(results: readonly LedgerResult[]): Receipt[] {
  const out: Receipt[] = []
  for (const entry of results) {
    if (typeof entry !== 'object' || entry === null) continue
    const asMessage = entry as {
      type?: unknown
      origin?: unknown
      message?: { content?: unknown }
    }
    if (asMessage.message !== undefined && Array.isArray(asMessage.message.content)) {
      if (asMessage.type !== 'user' || asMessage.origin !== undefined) continue
      for (const block of asMessage.message.content) {
        if (typeof block !== 'object' || block === null) continue
        const b = block as {
          type?: unknown
          tool_use_id?: unknown
          is_error?: unknown
          content?: unknown
        }
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
        out.push({ id: b.tool_use_id, isError: b.is_error === true, content: b.content })
      }
    } else if (typeof entry.tool_use_id === 'string') {
      out.push({
        id: entry.tool_use_id,
        isError: entry.is_error === true,
        content: entry.content,
      })
    }
  }
  return out
}

/** Synthetic receipts produced without the command ever running: sibling
 * cancellation, streaming fallback, and user rejection. They carry the same
 * fingerprint as the real attempt, so recording them blocks a legitimate
 * retry of a command that never failed. */
const SYNTHETIC_FAILURE_PREFIXES = [
  '<tool_use_error>Cancelled: parallel tool call',
  '<tool_use_error>Error: Streaming fallback - tool execution discarded',
  "The user doesn't want to proceed with this tool use.",
]

function isSyntheticFailure(text: string): boolean {
  return SYNTHETIC_FAILURE_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function failureText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return (block as { text: string }).text
      }
    }
  }
  return JSON.stringify(content ?? null) ?? ''
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.fingerprint === 'string' &&
    typeof e.tool === 'string' &&
    typeof e.argsSummary === 'string' &&
    typeof e.failure === 'string' &&
    typeof e.epoch === 'number' &&
    typeof e.at === 'number'
  )
}

function checkDirectory(dir: string, create: boolean): boolean {
  const parent = resolve(dir, '..')
  if (basename(dir) !== '.future-code' && parent !== dir && !checkDirectory(parent, create)) {
    return false
  }
  if (!existsSync(dir)) {
    if (!create) return false
    mkdirSync(dir, { recursive: true })
  }
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Unsafe .future-code state directory')
  }
  return true
}

function checkFile(file: string): void {
  if (!existsSync(file)) return
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Unsafe falsification-ledger state file')
  }
}

function pruneOldest(scopes: Record<string, Entry[]>): Record<string, Entry[]> {
  const out: Record<string, Entry[]> = {}
  for (const key of Object.keys(scopes)) out[key] = [...scopes[key]]
  let encoded = JSON.stringify({ schema: 1, scopes: out })
  while (Buffer.byteLength(encoded, 'utf8') > MAX_FILE_BYTES) {
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const key of Object.keys(out)) {
      const list = out[key]
      if (list.length === 0) continue
      let minAt = Number.POSITIVE_INFINITY
      for (const entry of list) {
        if (entry.at < minAt) minAt = entry.at
      }
      if (minAt < oldestAt) {
        oldestAt = minAt
        oldestKey = key
      }
    }
    if (oldestKey === null) break
    out[oldestKey].shift()
    encoded = JSON.stringify({ schema: 1, scopes: out })
  }
  return out
}

export class FalsificationLedger {
  private readonly dir: string
  private readonly file: string
  private goal: LedgerGoal | null = null
  private scopes: Record<string, Entry[]> = {}
  private loaded = false
  private currentEpoch = 0
  private readonly intercepted = new Set<string>()

  constructor(cwd: string, sessionId: string | null) {
    const base = resolve(cwd, '.future-code')
    this.dir = sessionId === null ? base : join(base, 'goals', sessionId)
    this.file = join(this.dir, 'falsified-attempts.json')
  }

  setGoal(goal: LedgerGoal | null): void {
    this.goal = goal
  }

  checkIntercept(toolName: string, args: unknown): string | null {
    try {
      if (toolName !== BASH_TOOL) return null
      const scope = scopeOf(this.goal)
      if (scope === null) return null
      const entries = this.entriesFor(scope)
      const fingerprint = fingerprintOf(toolName, args)
      const entry = entries.find((e) => e.fingerprint === fingerprint)
      if (!entry || entry.epoch !== this.currentEpoch || entry.failure.length === 0) {
        return null
      }
      return `This exact command was already falsified in this goal (recorded failure: ${entry.failure}). Repeating it cannot succeed. Change the approach: alter the command, fix the underlying cause first, or take a different verified path. Recorded attempt: ${entry.argsSummary}.`
    } catch {
      return null
    }
  }

  noteMutatingTool(): void {
    this.currentEpoch += 1
  }

  markIntercepted(id: string): void {
    if (this.intercepted.has(id)) return
    if (this.intercepted.size >= MAX_INTERCEPTED_IDS) {
      const oldest = this.intercepted.values().next().value
      if (oldest !== undefined) this.intercepted.delete(oldest)
    }
    this.intercepted.add(id)
  }

  record(
    goal: LedgerGoal | null,
    attempts: LedgerAttempt[],
    results: LedgerResult[],
  ): void {
    try {
      const scope = scopeOf(goal)
      if (scope === null) return
      if (attempts.length > MAX_BLOCKS || results.length > MAX_BLOCKS) return
      const byId = new Map<string, Receipt>()
      for (const receipt of extractReceipts(results)) {
        if (!byId.has(receipt.id)) byId.set(receipt.id, receipt)
      }
      const entries = this.entriesFor(scope)
      for (const attempt of attempts) {
        const id = typeof attempt.id === 'string' ? attempt.id : undefined
        if (id === undefined || this.intercepted.has(id)) continue
        if (attempt.name !== BASH_TOOL) continue
        const result = byId.get(id)
        if (result === undefined || !result.isError) continue
        const raw = failureText(result.content)
        // A cancelled/rejected attempt never ran: retrying it is legitimate.
        if (isSyntheticFailure(raw)) continue
        const failure = truncateBytes(raw, MAX_FAILURE_BYTES)
        if (failure.length === 0) continue
        const argsSummary = `${attempt.name}:${JSON.stringify(attempt.input ?? null)}`.slice(
          0,
          MAX_ARGS_SUMMARY,
        )
        const entry: Entry = {
          fingerprint: fingerprintOf(attempt.name, attempt.input),
          tool: attempt.name,
          argsSummary,
          failure,
          epoch: this.currentEpoch,
          at: Date.now(),
        }
        const idx = entries.findIndex((e) => e.fingerprint === entry.fingerprint)
        if (idx >= 0) entries.splice(idx, 1)
        entries.push(entry)
      }
      this.scopes[scope] = entries.slice(-MAX_ENTRIES)
      this.persist()
    } catch {
      // Fail open: recording must never break the tool loop.
    }
  }

  private entriesFor(scope: string): Entry[] {
    if (!this.loaded) {
      this.loaded = true
      this.scopes = this.load()
    }
    if (!this.scopes[scope]) this.scopes[scope] = []
    return this.scopes[scope]
  }

  private load(): Record<string, Entry[]> {
    try {
      if (!checkDirectory(this.dir, false)) return {}
      checkFile(this.file)
      const raw = readFileSync(this.file, 'utf8')
      if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) return {}
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null) return {}
      const schema = (parsed as { schema?: unknown }).schema
      const scopes = (parsed as { scopes?: unknown }).scopes
      if (schema !== 1 || typeof scopes !== 'object' || scopes === null) return {}
      const out: Record<string, Entry[]> = {}
      for (const key of Object.keys(scopes)) {
        const value = (scopes as Record<string, unknown>)[key]
        if (!Array.isArray(value)) continue
        const entries = value.filter(isEntry).slice(-MAX_ENTRIES)
        if (entries.length > 0) out[key] = entries
      }
      return out
    } catch {
      return {}
    }
  }

  private persist(): void {
    let scopes = this.scopes
    let encoded = JSON.stringify({ schema: 1, scopes })
    if (Buffer.byteLength(encoded, 'utf8') > MAX_FILE_BYTES) {
      scopes = pruneOldest(scopes)
      encoded = JSON.stringify({ schema: 1, scopes })
      this.scopes = scopes
    }
    checkDirectory(this.dir, true)
    checkFile(this.file)
    const tmp = join(this.dir, `.falsified-attempts-${randomUUID()}.tmp`)
    try {
      writeFileSync(tmp, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(tmp, this.file)
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
  }
}
