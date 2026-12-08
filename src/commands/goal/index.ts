import type { Command } from '../../commands.js'
import {
  enableAutoGoal,
  autoGoalReportPath,
  pauseAutoGoal,
  resumeAutoGoal,
  readAutoGoal,
  recordGoalSteering,
  classifyGoalHorizon,
  readMilestoneLedger,
  nextOpenMilestone,
  MAX_AUTO_GOAL_CONTINUATIONS,
  AUTO_GOAL_BLOCKER_GUIDANCE,
  type GoalHorizon,
} from './auto.ts'
import { DECISION_GUIDANCE } from '../../harness/decisionGuidance.ts'
import { discoverInstructionFiles, formatInstructionFiles } from './instructionFiles.ts'
import { parseLongProjectFeatures } from '../../harness/long-project/types.ts'
import { shouldRouteToFoundry, mintFrame } from '../../harness/long-project/objectiveHandoff.ts'
import { FrameStore } from '../../harness/long-project/frameStore.ts'
import { randomUUID } from 'node:crypto'

const goal: Command = {
  type: 'prompt',
  name: 'goal',
  description: 'Work on a durable goal until review or a blocker. Use --pause, --resume, --status, --steer, --horizon, or --limit N.',
  argumentHint: '[--auto] [--limit N] [--horizon short|long] [goal description]',
  progressMessage: 'Setting session goal',
  contentLength: 200,
  source: 'builtin',
  async getPromptForCommand(args: string) {
    const value = args.trim()
    const reportPath = autoGoalReportPath()
    if (value === '--next') {
      const state = readAutoGoal()
      const ledger = readMilestoneLedger()
      const next = nextOpenMilestone(ledger)
      if (!state || state.state === 'PAUSED') {
        return [{ type: 'text' as const, text: 'No active goal. Use /goal <description> to set one before /goal --next.' }]
      }
      if (ledger.length === 0) {
        return [{ type: 'text' as const, text: `No milestone ledger found in ${reportPath}. Add a "## Milestones" section with "- [ ] item" checkboxes, then run /goal --next again. The ledger survives compaction and anchors long-horizon work.` }]
      }
      if (!next) {
        return [{ type: 'text' as const, text: `All ${ledger.length} milestones are checked. Review the completion evidence; if verified, mark the goal Status: completed in ${reportPath}.` }]
      }
      const openCount = ledger.filter(m => !m.done).length
      return [{ type: 'text' as const, text: `Milestone frontier: ${ledger.length - openCount}/${ledger.length} complete, ${openCount} open.\n\nNEXT MILESTONE (#${next.index}): ${next.text}\n\nExecute this milestone now under the active goal "${state.goal}". Tick its checkbox (- [x]) in ${reportPath} with concrete evidence when done, then continue with the next open milestone or run /goal --next again. ${AUTO_GOAL_BLOCKER_GUIDANCE}` }]
    }
    if (value === '--status') {
      const state = readAutoGoal()
      return [{ type: 'text' as const, text: state ? JSON.stringify(state, null, 2) : 'No autonomous goal is configured.' }]
    }
    if (value === '--pause') {
      const state = pauseAutoGoal()
      return [{ type: 'text' as const, text: state ? 'Autonomous goal paused.' : 'No autonomous goal is configured.' }]
    }
    if (value === '--resume') {
      const state = resumeAutoGoal()
      const antiDrift = state?.previousGoal
        ? `\nSupersedes previous objective: ${state.previousGoal} (do not drift back to superseded work).`
        : ''
      const steering = state?.activeSteering?.length
        ? `\nActive constraints: ${state.activeSteering.join(' | ')}`
        : ''
      return [{ type: 'text' as const, text: state ? 'Autonomous goal resumed; its configured limit is preserved. Continue verified work on: ' + state.goal + antiDrift + steering + '\n\n' + DECISION_GUIDANCE + '\n\n' + AUTO_GOAL_BLOCKER_GUIDANCE : 'No autonomous goal is configured.' }]
    }
    if (value.startsWith('--steer ')) {
      const note = value.slice('--steer '.length).trim()
      if (!note) throw new Error('Usage: /goal --steer <constraint or guidance>')
      const state = recordGoalSteering(note)
      return [{
        type: 'text' as const,
        text: state
          ? `Recorded active steering constraint for goal "${state.goal}": ${note}\n\nPreserve this constraint in ${reportPath} and continue verified work.\n\n${DECISION_GUIDANCE}\n\n${AUTO_GOAL_BLOCKER_GUIDANCE}`
          : 'No autonomous goal is configured. Set a goal first with /goal <objective>.',
      }]
    }
    if (value) {
      let rest = value
      let limit: number | undefined
      let horizon: GoalHorizon | undefined
      while (rest.startsWith('--')) {
        if (rest === '--auto' || rest === '--limit' || rest === '--horizon') {
          throw new Error('Usage: /goal [--auto] [--limit N] [--horizon short|long] <goal>')
        }
        if (rest.startsWith('--auto ')) {
          rest = rest.slice('--auto '.length).trim()
          continue
        }
        if (rest.startsWith('--limit ')) {
          const match = /^--limit\s+(\d+)\s+([\s\S]+)$/.exec(rest)
          if (!match) throw new Error('Usage: /goal [--auto] --limit N <goal>')
          limit = Number(match[1])
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AUTO_GOAL_CONTINUATIONS)
            throw new Error('Autonomous limit must be between 1 and 100000')
          rest = match[2]!.trim()
          continue
        }
        if (rest.startsWith('--horizon ')) {
          const match = /^--horizon\s+(short|long|auto)\s+([\s\S]+)$/i.exec(rest)
          if (!match) throw new Error('Usage: /goal [--auto] --horizon short|long|auto <goal>')
          horizon = match[1]!.toLowerCase() as GoalHorizon
          rest = match[2]!.trim()
          continue
        }
        break
      }
      const goalText = rest.trim()
      if (!goalText) throw new Error('Usage: /goal [--auto] [--limit N] [--horizon short|long] <goal>')
      const state = enableAutoGoal(goalText, process.cwd(), limit ?? null, { horizon })
      // objective_handoff: when the feature is on, attach one durable frame so
      // the root objective and current subgoal survive compaction and restart.
      // Qualification is deterministic and zero-LLM; a short goal stays direct.
      if (parseLongProjectFeatures(process.env.FUTURE_CODE_LONG_PROJECT).has('objective_handoff')) {
        const frames = new FrameStore(process.cwd())
        const route = shouldRouteToFoundry({
          foundryFlag: false, hasActiveFrame: frames.has(), continuationCycle: state.continuations ?? 0,
        })
        if (route.route === 'foundry' && !frames.has()) {
          const now = new Date().toISOString()
          frames.write(mintFrame({
            rootId: randomUUID(), instruction: goalText,
            acceptanceContract: { acceptance: 'host-verified objective completion' },
            subgoalId: `${state.revision ?? 1}#subgoal-1`, subgoalText: goalText, nowIso: now,
          }))
        }
      }
      const resolvedHorizon = classifyGoalHorizon(goalText, state.horizon)
      const budget = state.maxContinuations === null ? 'no lifetime token cap; continues until verified completion, an external blocker, or an operator pause' : `no lifetime token cap; up to ${state.maxContinuations} automatic continuation turns`
      // Embed the repo-local AGENT*.md files verbatim in the /goal prompt so the
      // model receives their full content on this and every subsequent request.
      // The file bodies live in a human message; the fresh request anchor
      // re-attaches any edited/new file and otherwise dedupes them.
      const instructionFiles = formatInstructionFiles(discoverInstructionFiles(process.cwd()))
      const instructionNotice = instructionFiles
        ? `\n\n${instructionFiles}\n\nThe repository instruction files above are part of this goal. Follow them while you work and re-check them against the latest human instruction.`
        : ''
      const supersedeNotice = state.previousGoal
        ? `\nOBJECTIVE TRANSITION (Revision ${state.revision ?? 2}): This objective supersedes "${state.previousGoal}". Discard stale plans from the superseded objective and do not drift back to it.\n`
        : ''
      return [{ type: 'text' as const, text: `Autonomous goal armed (${budget}; horizon: ${resolvedHorizon}). The host continues after completed model turns. Preserve caller budgets and permissions; operator review remains separate from model claims.${supersedeNotice}\n\nGOAL: ${goalText}${instructionNotice}\n\n${DECISION_GUIDANCE}\n\nThe host has recorded this goal and Status: in_progress in ${reportPath}. Preserve its objective heading. For nontrivial work, maintain a milestone ledger: a "## Milestones" section with "- [ ] item" checkboxes (one per verifiable outcome, each independently checkable; for long-horizon work use 3-8 milestones ordered by dependency). Keep simple short tasks direct, without ceremonial ledger edits. Tick "- [x]" with concrete evidence only after verification. Execute the highest-impact next step and preserve durable progress and evidence. After the requested outcomes and independent checks succeed, set Status: completed. ${AUTO_GOAL_BLOCKER_GUIDANCE} Completing the goal does NOT end the session; remain fully available for subsequent instructions.` }]
    }
    return [{ type: 'text' as const, text: `Read the current goal from ${reportPath} if it exists. If it exists, summarize the current goal and the progress made so far. If it does not exist, tell the user that no goal has been set yet and suggest they use /goal <description> to set one.` }]
  },
}

export default goal
