#!/usr/bin/env node
/** Offline correctness regression gate; no package install or paid API calls. */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13) || process.platform === "win32") {
  console.error("Use Node >=22.13 on Linux/macOS/WSL (node:sqlite and POSIX process groups required).");
  process.exit(1);
}
function gate(command, args, timeout) {
  console.error(`\nGATE ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", timeout, env: process.env });
  if (result.error || result.signal || result.status !== 0) {
    console.error(result.error?.message ?? `Gate failed: status=${result.status}, signal=${result.signal ?? "none"}`);
    process.exit(result.status && result.status > 0 ? result.status : 1);
  }
}
gate(process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=1",
  "tests/correctness/acceptance.test.ts", "tests/correctness/replay.test.ts",
  "tests/correctness/response-liveness.test.ts",
  "tests/correctness/portable-context-recovery.test.ts",
  "tests/correctness/terminal-scrollback.test.ts",
  "tests/correctness/remote-response-liveness.test.ts",
  "tests/correctness/query-activity.test.ts", "tests/correctness/model-stream-liveness.test.ts",
  "tests/correctness/git-delivery-policy.test.ts", "tests/correctness/project-experience.test.ts",
  "tests/correctness/direct-execution.test.ts",
  "tests/correctness/bash-background-wakeup.test.ts", "tests/correctness/bash-sleep-guard.test.ts", "tests/correctness/powershell-sleep-guard.test.ts", "tests/correctness/diagnostics-latency.test.ts",
  "tests/correctness/diagnostics-mcp-latency.test.ts",
  "tests/correctness/git-delivery-effects.test.ts",
  "tests/correctness/opportunistic-task.test.ts",
  "tests/correctness/model-fallback-effects.test.ts", "tests/correctness/streaming-tool-executor.test.ts",
  "tests/correctness/streaming-gate-precedence.test.ts",
  "tests/correctness/self-improve-isolation.test.ts",
  "tests/correctness/self-improve-scheduler.test.ts",
  "tests/correctness/self-improve-project-feedback.test.ts",
  "tests/correctness/queue-wakeup.test.ts", "tests/correctness/working-context.test.ts",
  "tests/correctness/foreground-preparation.test.ts",
  "tests/correctness/foreground-repl.test.ts",
  "tests/correctness/goal-context.test.ts",
  "tests/correctness/goal-work-state.test.ts",
  "tests/correctness/goal-failure-evidence.test.ts",
  "tests/correctness/falsification-ledger.test.ts",
  "tests/correctness/goal-milestone-scope.test.ts",
  "tests/correctness/goal-task-lifecycle.test.ts",
  "tests/correctness/action-focus.test.ts",
  "tests/correctness/ask-user-question-autonomy.test.ts",
  "tests/correctness/goal-decision-flow.test.ts",
  "tests/correctness/entrypoint-derivation.test.ts",
  "tests/correctness/goal-prefix-stability.test.ts",
  "tests/correctness/tool-result-budget.test.ts",
  "tests/correctness/no-cache-microcompact.test.ts",
  "tests/correctness/permission-delivery.test.ts",
  "tests/correctness/permission-defaults.test.ts",
  "tests/correctness/remote-permission-closure.test.ts",
  "tests/correctness/sensitive-file-permissions.test.ts",
  "tests/correctness/token-estimation-anchor.test.ts",
  "tests/correctness/file-read-token-budget.test.ts",
  "tests/correctness/file-read-token-count.test.ts",
  "tests/correctness/task-productivity-observer.test.ts",
  "tests/correctness/provider-retry-policy.test.ts",
  "tests/correctness/routine-decision-policy.test.ts",
  "tests/correctness/file-read-cache.test.ts",
  "tests/correctness/cleanup-subagents.test.ts",
  "tests/correctness/read-range-coverage.test.ts",
  "tests/correctness/read-dedup-wiring.test.ts",
  "tests/correctness/task-output-memory.test.ts",
  "tests/correctness/reblock-guard.test.ts",
  "tests/correctness/reblock-guard-wiring.test.ts",
  "tests/correctness/byte-bounded-cache.test.ts",
  "tests/correctness/project-digest.test.ts",
  "tests/correctness/project-digest-wiring.test.ts",
  "tests/correctness/setup-dialog-autonomy.test.ts",
  "tests/correctness/system-resources.test.ts",
  // Huanxin adapter surface (RSI delta): offline, fake-daemon, no infra.
  "tests/huanxin/huanxin-adapter.test.ts",
  "tests/huanxin/kernel-worker-ws-base.test.ts",
  "tests/huanxin/kernel-worker-client-restart.test.ts",
  "tests/huanxin/kernel-worker-client-spawn-failure.test.ts",
  "tests/huanxin/kernel-worker-client-wedge.test.ts",
  "tests/huanxin/kernel-worker-client-serial.test.ts",
  "tests/huanxin/kernel-worker-ws-recovery.test.ts",
  "tests/huanxin/kernel-worker-client-queued-hardcap.test.ts",
  "tests/huanxin/kernel-worker-fetch-bounded.test.ts",
  "tests/huanxin/kernel-worker-timeout-recovery.test.ts",
  "tests/huanxin/kernel-worker-create-503.test.ts",
  "tests/huanxin/kernel-worker-fallback-ttl.test.ts",
  "tests/huanxin/kernel-worker-breaker-backoff.test.ts",
  "tests/huanxin/node-resolve.test.ts"], 900000);
const python = process.env.PYTHON ?? "python3";
gate(python, ["-m", "unittest", "discover", "-s", "tests/correctness", "-p", "test_*.py", "-v"], 60000);
gate(python, ["-m", "unittest", "discover", "-s", "tests/research-jobs", "-p", "test_*.py", "-v"], 120000);
gate(python, ["-m", "unittest", "discover", "-s", "experiments/v2_11", "-p", "test_*.py", "-v"], 120000);
console.error("\nCorrectness gates passed. This is not a full Bun/CLI or live-provider certification.");

