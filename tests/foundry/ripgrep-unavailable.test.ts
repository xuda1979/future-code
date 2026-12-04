import test from "node:test";
import assert from "node:assert/strict";
import {
  isRipgrepUnavailableError,
  ripgrepUnavailableError,
} from "../../src/utils/ripgrepUnavailable.ts";

const UNAVAILABLE =
  "ripgrep executable unavailable: install rg on PATH or supply a binary with an embedded rg applet. Shell aliases and functions are not executable files.";

test("detects the ripgrep-unavailable configuration error", () => {
  assert.equal(isRipgrepUnavailableError(new Error(UNAVAILABLE)), true);
  assert.equal(isRipgrepUnavailableError(new Error("ENOENT: no such file")), false);
  assert.equal(isRipgrepUnavailableError(new Error("ripgrep exited with code 2")), false);
  assert.equal(isRipgrepUnavailableError("ripgrep executable unavailable"), false);
  assert.equal(isRipgrepUnavailableError(undefined), false);
});

test("rewrites unavailable error with actionable tool-switch guidance", () => {
  const rewritten = ripgrepUnavailableError(new Error(UNAVAILABLE));
  assert.ok(rewritten instanceof Error);
  assert.match(rewritten.message, /ripgrep executable unavailable/);
  assert.match(rewritten.message, /retrying will fail the same way/);
  assert.match(rewritten.message, /Use Bash instead/);
  assert.match(rewritten.message, /install ripgrep so `rg` is on PATH/);
});

test("leaves unrelated errors alone", () => {
  assert.equal(ripgrepUnavailableError(new Error("ripgrep exited with code 2")), null);
  assert.equal(ripgrepUnavailableError(new Error("Path does not exist: nope")), null);
});
