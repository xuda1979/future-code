import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyTrace, parseCheckTrace } from "../../src/harness/foundry/swarm/traceEvidence.ts";

const frame = (middle: string) => `1000 execve("/bin/check", ["check"], 0x0) = 0
${middle}
1000 exit_group(0) = ?
`;
const root = "/tmp/isolated/worktree";
test("a fully traced native child reading a changed input prevents suspected-flake attribution", () => {
  const base = parseCheckTrace(frame(`1000 clone(child_stack=NULL, flags=SIGCHLD) = 1001
1001 openat(AT_FDCWD, "fixtures/native-input", O_RDONLY) = 5
1001 exit_group(0) = ?`), root);
  assert.equal(base.coverage, "COMPLETE");
  assert.deepEqual(base.files, ["fixtures/native-input"]);
  assert.equal(classifyTrace(base, base, ["fixtures/native-input"], {}).disposition, "candidate_dependency");
  assert.equal(classifyTrace(base, base, ["unread.ts"], {}).disposition, "suspected_flake");
});

test("a previously missing path participates in the exact dependency intersection", () => {
  const base = parseCheckTrace(frame('1000 newfstatat(AT_FDCWD, "config/optional.json", {}, 0) = -1 ENOENT (No such file or directory)'), root);
  assert.deepEqual(base.misses, ["config/optional.json"]);
  assert.equal(classifyTrace(base, base, ["config/optional.json"], {}).disposition, "candidate_dependency");
  assert.equal(classifyTrace(base, base, ["config/other.json"], {}).disposition, "suspected_flake");
});

test("trace gaps, untraced children and ambiguous descriptors cannot quarantine a required failure", () => {
  const baseline = parseCheckTrace(frame('1000 openat(AT_FDCWD, "fixture", O_RDONLY) = 5'), root);
  for (const missing of [
    "1000 clone(child_stack=NULL, flags=SIGCHLD) = 1001",
    '1000 openat(8, "relative", O_RDONLY) = 3',
    '1000 openat(AT_FDCWD, "fixture", O_RDONLY <unfinished ...>',
    "1000 io_uring_setup(32, {}) = 8",
    '1000 chdir("a") = 0',
  ]) {
    const trace = parseCheckTrace(frame(missing), root);
    assert.equal(trace.coverage, "INCOMPLETE");
    assert.equal(classifyTrace(baseline, trace, ["unrelated.ts"], {}).disposition, "incomplete");
  }
});
