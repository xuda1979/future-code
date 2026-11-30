import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyTrace, parseCheckTrace, traceArgs } from "../../src/harness/foundry/swarm/traceEvidence.ts";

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

test("an opened fd binds both the requested path and the traced target", () => {
  const trace = parseCheckTrace(frame(`1000 openat(AT_FDCWD, "alias", O_RDONLY) = 5<${root}/fixture>`), root);
  assert.deepEqual(trace.files, ["alias", "fixture"]);
  assert.equal(classifyTrace(trace, trace, ["fixture"], {}).disposition, "candidate_dependency");
});

const strace = process.env.FUTURE_CODE_TEST_STRACE;
test("a Linux syscall trace covers a native subprocess, resolved link and negative path probe",
  { skip: process.platform !== "linux" || !strace }, () => {
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), "future-v211-trace-")));
    try {
      writeFileSync(join(worktree, "fixture"), "content\n");
      symlinkSync("fixture", join(worktree, "alias"));
      const trace = join(worktree, "trace.log");
      const result = spawnSync(strace!, [...traceArgs, "-o", trace, "/bin/sh", "-c",
        "/bin/cat alias >/dev/null && test ! -e missing"], { cwd: worktree, encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      const evidence = parseCheckTrace(readFileSync(trace, "utf8"), worktree);
      assert.equal(evidence.coverage, "COMPLETE", evidence.reason.join(", "));
      assert.ok(evidence.files.includes("alias") && evidence.files.includes("fixture"));
      assert.ok(evidence.misses.includes("missing"));
      assert.equal(classifyTrace(evidence, evidence, ["missing"], {}).disposition, "candidate_dependency");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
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
