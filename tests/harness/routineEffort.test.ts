/**
 * Tests for the E5 routine-turn effort router: env gate, failure-signal
 * escalation, and composition with the existing effort chain (router
 * off => existing chain untouched).
 */
import { describe, expect, test } from "bun:test"
import {
  getRoutineEffortLevel,
  historyHasFailureSignal,
  resolveRoutineEffort,
} from "../../src/utils/routineEffort.ts"
import type { Message } from "../../src/types/message.ts"

function userToolResult(isError?: boolean): Message {
  return {
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "t1", is_error: isError }],
    },
  } as unknown as Message
}

function plainUser(text: string): Message {
  return { type: "user", message: { content: text } } as unknown as Message
}

describe("getRoutineEffortLevel", () => {
  test("unset by default; accepts low/medium/high; rejects others", () => {
    const saved = process.env.FUTURE_CODE_ROUTINE_EFFORT
    try {
      delete process.env.FUTURE_CODE_ROUTINE_EFFORT
      expect(getRoutineEffortLevel()).toBeUndefined()
      for (const level of ["low", "medium", "high", "LOW", "High"]) {
        process.env.FUTURE_CODE_ROUTINE_EFFORT = level
        expect(getRoutineEffortLevel()).toBe(level.toLowerCase())
      }
      process.env.FUTURE_CODE_ROUTINE_EFFORT = "max"
      expect(getRoutineEffortLevel()).toBeUndefined()
      process.env.FUTURE_CODE_ROUTINE_EFFORT = ""
      expect(getRoutineEffortLevel()).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.FUTURE_CODE_ROUTINE_EFFORT
      else process.env.FUTURE_CODE_ROUTINE_EFFORT = saved
    }
  })
})

describe("historyHasFailureSignal", () => {
  test("detects an errored tool_result", () => {
    expect(historyHasFailureSignal([userToolResult(true)])).toBe(true)
  })

  test("no signal on clean tool_result", () => {
    expect(historyHasFailureSignal([userToolResult(false)])).toBe(false)
  })

  test("no signal on plain text history", () => {
    expect(
      historyHasFailureSignal([plainUser("fix the bug"), userToolResult(false)]),
    ).toBe(false)
  })

  test("no signal on empty history", () => {
    expect(historyHasFailureSignal([])).toBe(false)
  })

  test("tolerates non-array content", () => {
    const msg = {
      type: "user",
      message: { content: "plain" },
    } as unknown as Message
    expect(historyHasFailureSignal([msg])).toBe(false)
  })
})

describe("resolveRoutineEffort", () => {
  test("router off => undefined always", () => {
    const saved = process.env.FUTURE_CODE_ROUTINE_EFFORT
    try {
      delete process.env.FUTURE_CODE_ROUTINE_EFFORT
      expect(resolveRoutineEffort([userToolResult(true)])).toBeUndefined()
      expect(resolveRoutineEffort([plainUser("x")])).toBeUndefined()
    } finally {
      if (saved !== undefined) process.env.FUTURE_CODE_ROUTINE_EFFORT = saved
    }
  })

  test("router on: routine history => level", () => {
    const saved = process.env.FUTURE_CODE_ROUTINE_EFFORT
    try {
      process.env.FUTURE_CODE_ROUTINE_EFFORT = "low"
      expect(resolveRoutineEffort([plainUser("fix it"), userToolResult(false)])).toBe("low")
    } finally {
      if (saved === undefined) delete process.env.FUTURE_CODE_ROUTINE_EFFORT
      else process.env.FUTURE_CODE_ROUTINE_EFFORT = saved
    }
  })

  test("router on: failure signal => undefined (escalate)", () => {
    const saved = process.env.FUTURE_CODE_ROUTINE_EFFORT
    try {
      process.env.FUTURE_CODE_ROUTINE_EFFORT = "low"
      expect(
        resolveRoutineEffort([plainUser("fix it"), userToolResult(true)]),
      ).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.FUTURE_CODE_ROUTINE_EFFORT
      else process.env.FUTURE_CODE_ROUTINE_EFFORT = saved
    }
  })
})
