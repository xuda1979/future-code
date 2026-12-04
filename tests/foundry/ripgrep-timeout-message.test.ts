import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveRipgrepTimeoutMs,
  ripgrepTimeoutMessage,
} from "../../src/utils/ripgrepTimeout.ts";

const ENV_KEY = "FUTURE_CODE_GLOB_TIMEOUT_SECONDS";

function env(value: string | undefined): NodeJS.ProcessEnv {
  return value === undefined ? {} : { [ENV_KEY]: value };
}

test("default timeout is 20s on non-WSL and 60s on WSL", () => {
  assert.equal(resolveRipgrepTimeoutMs(false, env(undefined)), 20_000);
  assert.equal(resolveRipgrepTimeoutMs(true, env(undefined)), 60_000);
});

test("FUTURE_CODE_GLOB_TIMEOUT_SECONDS overrides the default", () => {
  assert.equal(resolveRipgrepTimeoutMs(false, env("45")), 45_000);
  assert.equal(resolveRipgrepTimeoutMs(true, env("45")), 45_000);
});

test("timeout message reports the configured value, not a hardcoded 20s", () => {
  const message = ripgrepTimeoutMessage(false, env("45"));
  assert.match(message, /timed out after 45 seconds/);
  assert.doesNotMatch(message, /after 20 seconds/);
});

test("timeout message falls back to the platform default when unset", () => {
  assert.match(
    ripgrepTimeoutMessage(false, env(undefined)),
    /timed out after 20 seconds/,
  );
  assert.match(
    ripgrepTimeoutMessage(true, env(undefined)),
    /timed out after 60 seconds/,
  );
});

test("invalid or non-positive values fall back to the default", () => {
  assert.equal(resolveRipgrepTimeoutMs(false, env("abc")), 20_000);
  assert.equal(resolveRipgrepTimeoutMs(false, env("0")), 20_000);
  assert.equal(resolveRipgrepTimeoutMs(false, env("")), 20_000);
});
