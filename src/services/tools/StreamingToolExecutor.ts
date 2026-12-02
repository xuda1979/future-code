import type { ToolUseBlock } from '@future/sdk/resources/index.mjs'
import {
  createUserMessage,
  REJECT_MESSAGE,
  withMemoryCorrectionHint,
} from 'src/utils/messages.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type Tools, type ToolUseContext } from '../../Tool.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { createChildAbortController } from '../../utils/abortController.js'
import { runToolUse } from './toolExecution.js'

type MessageUpdate = {
  message?: Message
  newContext?: ToolUseContext
}

type ToolStatus = 'queued' | 'executing' | 'completed' | 'yielded'

type TrackedTool = {
  id: string
  block: ToolUseBlock
  assistantMessage: AssistantMessage
  status: ToolStatus
  isConcurrencySafe: boolean
  promise?: Promise<void>
  results?: Message[]
  // Progress messages are stored separately and yielded immediately
  pendingProgress: Message[]
  contextModifiers?: Array<(context: ToolUseContext) => ToolUseContext>
}

/**
 * Executes tools as they stream in with concurrency control.
 * - Concurrent-safe tools can execute in parallel with other concurrent-safe tools
 * - Non-concurrent tools must execute alone (exclusive access)
 * - Results are buffered and emitted in the order tools were received
 */
export class StreamingToolExecutor {
  private tools: TrackedTool[] = []
  private toolUseContext: ToolUseContext
  private hasErrored = false
  private erroredToolDescription = ''
  // A returned error from a read-only shell command must not discard useful
  // evidence from independent reads. Keep the error as an ordering barrier:
  // drain that safe batch, then cancel dependent mutations and their suffix.
  private pendingReadOnlyBatchFailure?: string
  // Child of toolUseContext.abortController. Fires when a Bash tool errors
  // so sibling subprocesses die immediately instead of running to completion.
  // Aborting this does NOT abort the parent — query.ts won't end the turn.
  private siblingAbortController: AbortController
  private discarded = false
  private collectionFailure?: { error: unknown }
  // Signal to wake up getRemainingResults when progress is available
  private progressAvailableResolve?: () => void
  // Exact executing-tool census. `canExecuteTool` used to filter the whole
  // queue per queued tool (O(N²) arrays/allocations for a parallel batch);
  // the counters preserve the same admission rule in O(1). Both are
  // incremented in executeTool and decremented in the completion chain that
  // every executing tool is guaranteed to reach, so they never drift.
  private executingCount = 0
  private executingNonSafeCount = 0

  constructor(
    private readonly toolDefinitions: Tools,
    private readonly canUseTool: CanUseToolFn,
    toolUseContext: ToolUseContext,
  ) {
    this.toolUseContext = toolUseContext
    this.siblingAbortController = createChildAbortController(
      toolUseContext.abortController,
    )
  }

  /**
   * Abandon a model attempt only before it admits any tools. Once a call has
   * been admitted its actual outcome must be collected before replacement work.
   */
  discard(): void {
    if (this.tools.length > 0) {
      throw new Error('Cannot discard admitted tools; collect their actual results before retrying the model')
    }
    this.discarded = true
  }

  /**
   * Add a tool to the execution queue. Will start executing immediately if conditions allow.
   */
  addTool(block: ToolUseBlock, assistantMessage: AssistantMessage): void {
    const toolDefinition = findToolByName(this.toolDefinitions, block.name)
    if (!toolDefinition) {
      this.tools.push({
        id: block.id,
        block,
        assistantMessage,
        status: 'completed',
        isConcurrencySafe: true,
        pendingProgress: [],
        results: [
          createUserMessage({
            content: [
              {
                type: 'tool_result',
                content: `<tool_use_error>Error: No such tool available: ${block.name}</tool_use_error>`,
                is_error: true,
                tool_use_id: block.id,
              },
            ],
            toolUseResult: `Error: No such tool available: ${block.name}`,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        ],
      })
      return
    }

    const parsedInput = (() => {
      try { return toolDefinition.inputSchema.safeParse(block.input) }
      catch { return { success: false as const } }
    })()
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(toolDefinition.isConcurrencySafe(parsedInput.data))
          } catch {
            return false
          }
        })()
      : false
    this.tools.push({
      id: block.id,
      block,
      assistantMessage,
      status: 'queued',
      isConcurrencySafe,
      pendingProgress: [],
    })

    this.processQueue()
  }

  /**
   * Check if a tool can execute based on current concurrency state
   */
  private canExecuteTool(isConcurrencySafe: boolean): boolean {
    return (
      this.executingCount === 0 ||
      (isConcurrencySafe && this.executingNonSafeCount === 0)
    )
  }

  /**
   * Process the queue, starting tools when concurrency conditions allow
   */
  private processQueue(): void {
    for (const tool of this.tools) {
      if (tool.status !== 'queued') continue

      if (this.canExecuteTool(tool.isConcurrencySafe)) {
        if (!tool.isConcurrencySafe && this.pendingReadOnlyBatchFailure !== undefined) {
          this.hasErrored = true
          this.erroredToolDescription = this.pendingReadOnlyBatchFailure
          this.pendingReadOnlyBatchFailure = undefined
          this.siblingAbortController.abort('sibling_error')
        }
        this.executeTool(tool)
      } else {
        // Can't execute this tool yet, and since we need to maintain order for non-concurrent tools, stop here
        if (!tool.isConcurrencySafe) break
      }
    }
  }

  private createSyntheticErrorMessage(
    toolUseId: string,
    reason: 'sibling_error' | 'user_interrupted' | 'streaming_fallback',
    assistantMessage: AssistantMessage,
  ): Message {
    // For user interruptions (ESC to reject), use REJECT_MESSAGE so the UI shows
    // "User rejected edit" instead of "Error editing file"
    if (reason === 'user_interrupted') {
      return createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: withMemoryCorrectionHint(REJECT_MESSAGE),
            is_error: true,
            tool_use_id: toolUseId,
          },
        ],
        toolUseResult: 'User rejected tool use',
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
    if (reason === 'streaming_fallback') {
      return createUserMessage({
        content: [
          {
            type: 'tool_result',
            content:
              '<tool_use_error>Error: Streaming fallback - tool execution discarded</tool_use_error>',
            is_error: true,
            tool_use_id: toolUseId,
          },
        ],
        toolUseResult: 'Streaming fallback - tool execution discarded',
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
    const desc = this.erroredToolDescription
    const msg = desc
      ? `Cancelled: parallel tool call ${desc} errored`
      : 'Cancelled: parallel tool call errored'
    return createUserMessage({
      content: [
        {
          type: 'tool_result',
          content: `<tool_use_error>${msg}</tool_use_error>`,
          is_error: true,
          tool_use_id: toolUseId,
        },
      ],
      toolUseResult: msg,
      sourceToolAssistantUUID: assistantMessage.uuid,
    })
  }

  /**
   * Determine why a tool should be cancelled.
   */
  private getAbortReason(
    tool: TrackedTool,
  ): 'sibling_error' | 'user_interrupted' | 'streaming_fallback' | null {
    if (this.discarded) {
      return 'streaming_fallback'
    }
    if (this.hasErrored) {
      return 'sibling_error'
    }
    if (this.toolUseContext.abortController.signal.aborted) {
      // 'interrupt' means the user typed a new message while tools were
      // running. Only cancel tools whose interruptBehavior is 'cancel';
      // 'block' tools shouldn't reach here (abort isn't fired).
      if (this.toolUseContext.abortController.signal.reason === 'interrupt') {
        return this.getToolInterruptBehavior(tool) === 'cancel'
          ? 'user_interrupted'
          : null
      }
      return 'user_interrupted'
    }
    return null
  }

  private getToolInterruptBehavior(tool: TrackedTool): 'cancel' | 'block' {
    const definition = findToolByName(this.toolDefinitions, tool.block.name)
    if (!definition?.interruptBehavior) return 'block'
    try {
      return definition.interruptBehavior()
    } catch {
      return 'block'
    }
  }

  private getToolDescription(tool: TrackedTool): string {
    const input = tool.block.input as Record<string, unknown> | undefined
    const summary = input?.command ?? input?.file_path ?? input?.pattern ?? ''
    if (typeof summary === 'string' && summary.length > 0) {
      const truncated =
        summary.length > 40 ? summary.slice(0, 40) + '\u2026' : summary
      return `${tool.block.name}(${truncated})`
    }
    return tool.block.name
  }

  private updateInterruptibleState(): void {
    const executing = this.tools.filter(t => t.status === 'executing')
    this.toolUseContext.setHasInterruptibleToolInProgress?.(
      executing.length > 0 &&
        executing.every(t => this.getToolInterruptBehavior(t) === 'cancel'),
    )
  }

  /**
   * Execute a tool and collect its results
   */
  private executeTool(tool: TrackedTool): void {
    tool.status = 'executing'
    this.executingCount++
    if (!tool.isConcurrencySafe) this.executingNonSafeCount++

    const messages: Message[] = []
    const contextModifiers: Array<(context: ToolUseContext) => ToolUseContext> =
      []

    const collectResults = async () => {
      this.toolUseContext.setInProgressToolUseIDs(prev => new Set(prev).add(tool.id))
      this.updateInterruptibleState()
      // If already aborted (by error or user), generate synthetic error block instead of running the tool
      const initialAbortReason = this.getAbortReason(tool)
      if (initialAbortReason) {
        messages.push(
          this.createSyntheticErrorMessage(
            tool.id,
            initialAbortReason,
            tool.assistantMessage,
          ),
        )
        tool.results = messages
        tool.contextModifiers = contextModifiers
        return
      }

      // Per-tool child controller. Lets siblingAbortController kill running
      // subprocesses (Bash spawns listen to this signal) when a Bash error
      // cascades. Permission-dialog rejection also aborts this controller
      // (PermissionContext.ts cancelAndAbort) — that abort must bubble up to
      // the query controller so the query loop's post-tool abort check ends
      // the turn. Without bubble-up, ExitPlanMode "clear context + auto"
      // sends REJECT_MESSAGE to the model instead of aborting (#21056 regression).
      const toolAbortController = createChildAbortController(
        this.siblingAbortController,
      )
      toolAbortController.signal.addEventListener(
        'abort',
        () => {
          if (
            toolAbortController.signal.reason !== 'sibling_error' &&
            !this.toolUseContext.abortController.signal.aborted &&
            !this.discarded
          ) {
            this.toolUseContext.abortController.abort(
              toolAbortController.signal.reason,
            )
          }
        },
        { once: true },
      )

      const generator = runToolUse(
        tool.block,
        tool.assistantMessage,
        this.canUseTool,
        { ...this.toolUseContext, abortController: toolAbortController },
      )

      // Track if this specific tool has produced an error result.
      // This prevents the tool from receiving a duplicate "sibling error"
      // message when it is the one that caused the error.
      let thisToolErrored = false

      for await (const update of generator) {
        // Check if we were aborted by a sibling tool error or user interruption.
        // Only add the synthetic error if THIS tool didn't produce the error.
        const abortReason = this.getAbortReason(tool)
        if (abortReason && !thisToolErrored) {
          messages.push(
            this.createSyntheticErrorMessage(
              tool.id,
              abortReason,
              tool.assistantMessage,
            ),
          )
          break
        }

        const isErrorResult =
          update.message?.type === 'user' &&
          Array.isArray(update.message.message.content) &&
          update.message.message.content.some(
            _ => _.type === 'tool_result' && _.is_error === true,
          )

        if (isErrorResult) {
          thisToolErrored = true
          // Exclusive Bash commands can have implicit dependency chains (e.g.
          // mkdir fails → subsequent commands pointless), so fail immediately.
          // Read-only Bash failures retain independent batch receipts; the next
          // exclusive tool remains a cancellation barrier. Thrown/framework
          // failures still cancel immediately through recordExecutionFailure.
          if (tool.block.name === BASH_TOOL_NAME) {
            if (tool.isConcurrencySafe) {
              this.pendingReadOnlyBatchFailure ??= this.getToolDescription(tool)
            } else {
              this.hasErrored = true
              this.erroredToolDescription = this.getToolDescription(tool)
              this.siblingAbortController.abort('sibling_error')
            }
          }
        }

        if (update.message) {
          // Progress messages go to pendingProgress for immediate yielding
          if (update.message.type === 'progress') {
            tool.pendingProgress.push(update.message)
            // Signal that progress is available
            if (this.progressAvailableResolve) {
              this.progressAvailableResolve()
              this.progressAvailableResolve = undefined
            }
          } else {
            messages.push(update.message)
          }
        }
        if (update.contextModifier) {
          contextModifiers.push(update.contextModifier.modifyContext)
        }
      }
      tool.results = messages
      tool.contextModifiers = contextModifiers
      if (!messages.some(message => message.type === 'user' && Array.isArray(message.message.content) &&
        message.message.content.some(block => block.type === 'tool_result' && block.tool_use_id === tool.id))) {
        throw new Error('Tool stream ended without a result for the admitted call')
      }

      // NOTE: we currently don't support context modifiers for concurrent
      //       tools. None are actively being used, but if we want to use
      //       them in concurrent tools, we need to support that here.
      if (!tool.isConcurrencySafe && contextModifiers.length > 0) {
        for (const modifier of contextModifiers) {
          this.toolUseContext = modifier(this.toolUseContext)
        }
      }
    }

    const promise = collectResults().catch(error => {
      this.recordExecutionFailure(tool, messages, error)
    }).then(() => {
      tool.contextModifiers = contextModifiers
      tool.status = 'completed'
      this.executingCount--
      if (!tool.isConcurrencySafe) this.executingNonSafeCount--
      try { this.updateInterruptibleState() }
      catch (error) { this.recordExecutionFailure(tool, messages, error) }
      this.progressAvailableResolve?.()
      this.progressAvailableResolve = undefined
    })
    tool.promise = promise

    // Observe rejection too: a detached finally() would create an unhandled
    // rejection. Normal tool/stream failures above become paired diagnostics.
    void promise.then(() => this.processQueue(), error => {
      // Preserve rejection propagation if even diagnostic construction fails.
      // The shared waiter must wake on rejection as well as normal completion.
      this.collectionFailure ??= { error }
      this.progressAvailableResolve?.()
      this.progressAvailableResolve = undefined
      this.processQueue()
    })
  }

  private recordExecutionFailure(tool: TrackedTool, messages: Message[], error: unknown): void {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 1000)
    const diagnostic = `Tool result processing failed: ${detail}. External effects may already exist; inspect and reconcile them before retrying.`
    let paired = false
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!
      if (message.type !== 'user' || !Array.isArray(message.message.content)) continue
      const content = message.message.content.map(block => {
        if (block.type !== 'tool_result' || block.tool_use_id !== tool.id) return block
        paired = true
        return { ...block, is_error: true as const, content: typeof block.content === 'string'
          ? block.content + '\n\n' + diagnostic
          : [...(block.content ?? []), { type: 'text' as const, text: diagnostic }] }
      })
      messages[i] = { ...message, message: { ...message.message, content } }
    }
    if (!paired) messages.push(createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: tool.id, is_error: true, content: diagnostic }],
      toolUseResult: diagnostic, sourceToolAssistantUUID: tool.assistantMessage.uuid,
    }))
    tool.results = messages
    if (tool.block.name === BASH_TOOL_NAME) {
      this.hasErrored = true
      this.erroredToolDescription = this.getToolDescription(tool)
      this.siblingAbortController.abort('sibling_error')
    }
  }

  /**
   * Get any completed results that haven't been yielded yet (non-blocking)
   * Maintains order where necessary
   * Also yields any pending progress messages immediately
   */
  *getCompletedResults(): Generator<MessageUpdate, void> {
    if (this.discarded) {
      return
    }

    // Progress is advisory and may cross an exclusive result barrier. Drain it
    // separately so a buffered result cannot hide later tools' progress.
    for (const tool of this.tools) {
      while (tool.pendingProgress.length > 0) {
        const progressMessage = tool.pendingProgress.shift()!
        yield { message: progressMessage, newContext: this.toolUseContext }
      }
    }

    for (const tool of this.tools) {
      if (tool.status === 'yielded') {
        continue
      }

      if (tool.status === 'completed' && tool.results) {
        tool.status = 'yielded'

        for (const message of tool.results) {
          yield { message, newContext: this.toolUseContext }
        }

        markToolUseAsComplete(this.toolUseContext, tool.id)
      } else if (tool.status === 'executing' && !tool.isConcurrencySafe) {
        break
      }
    }
  }

  /**
   * Check if any tool has pending progress messages
   */
  private hasPendingProgress(): boolean {
    return this.tools.some(t => t.pendingProgress.length > 0)
  }

  /**
   * Wait for remaining tools and yield their results as they complete
   * Also yields progress messages as they become available
   */
  async *getRemainingResults(): AsyncGenerator<MessageUpdate, void> {
    if (this.discarded) {
      return
    }

    while (this.hasUnfinishedTools()) {
      if (this.collectionFailure) throw this.collectionFailure.error
      this.processQueue()

      for (const result of this.getCompletedResults()) {
        yield result
      }

      // If we still have executing tools but nothing completed, wait for any to complete
      // OR for progress to become available
      if (
        this.hasExecutingTools() &&
        !this.hasCompletedResults() &&
        !this.hasPendingProgress()
      ) {
        // Both progress and completion already signal this waiter. Racing
        // every executing promise on every progress event retains an observer
        // per event on a long-running sibling until that sibling completes.
        // There is no await between checking state and arming the waiter.
        await new Promise<void>(resolve => {
          this.progressAvailableResolve = resolve
        })
      }
    }

    if (this.collectionFailure) throw this.collectionFailure.error
    for (const result of this.getCompletedResults()) {
      yield result
    }
  }

  /**
   * Check if there are any completed results ready to yield
   */
  private hasCompletedResults(): boolean {
    // Match getCompletedResults' visibility. A ready result (for example an
    // unknown-tool diagnostic) behind an executing exclusive tool cannot be
    // yielded yet. Treating it as ready causes a synchronous busy loop that
    // prevents the running tool, timers and cancellation from ever completing.
    for (const tool of this.tools) {
      if (tool.status === 'completed') return true
      if (tool.status === 'executing' && !tool.isConcurrencySafe) return false
    }
    return false
  }

  /**
   * Check if there are any tools still executing
   */
  private hasExecutingTools(): boolean {
    return this.tools.some(t => t.status === 'executing')
  }

  /**
   * Check if there are any unfinished tools
   */
  private hasUnfinishedTools(): boolean {
    return this.tools.some(t => t.status !== 'yielded')
  }

  /**
   * Get the current tool use context (may have been modified by context modifiers)
   */
  getUpdatedContext(): ToolUseContext {
    return this.toolUseContext
  }
}

function markToolUseAsComplete(
  toolUseContext: ToolUseContext,
  toolUseID: string,
) {
  toolUseContext.setInProgressToolUseIDs(prev => {
    const next = new Set(prev)
    next.delete(toolUseID)
    return next
  })
}
