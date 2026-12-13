import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Run the production initializeEntrypoint region verbatim (main.tsx). A
// non-interactive child of an interactive CLI session inherits
// FUTURE_CODE_ENTRYPOINT=cli; the stale identity failed the print-mode
// standaloneGoal gate (print.ts requires 'sdk-cli') so a headless /loop
// armed no durable goal and died on the first transient provider error
// instead of entering bounded recovery. The fix re-derives the entrypoint
// in exactly that case; explicit launcher markers keep their identity.
const mainSource = readFileSync(new URL('../../src/main.tsx', import.meta.url), 'utf8');
const fnStart = mainSource.indexOf('function initializeEntrypoint(');
const fnEnd = mainSource.indexOf('\n}', fnStart);
assert.ok(fnStart > 0 && fnEnd > fnStart, 'initializeEntrypoint region not found in main.tsx');
const fnBody = mainSource.slice(fnStart, fnEnd + 2); // include the closing "\n}"
assert.match(fnBody, /FUTURE_CODE_ENTRYPOINT === 'cli' && isNonInteractive/,
  'the cli-child re-derivation guard must remain in initializeEntrypoint');
const initializeEntrypoint = new Function('process', 'isEnvTruthy',
  stripTypeScriptTypes(fnBody.replace('function initializeEntrypoint(', 'function initializeEntrypoint('), { mode: 'strip' }) +
  '\nreturn initializeEntrypoint;') as unknown as
  (proc: NodeJS.Process, truthy: (v: string | undefined) => boolean) => (isNonInteractive: boolean) => void;

function runEntry(env: Record<string, string | undefined>, isNonInteractive: boolean, argv: string[] = []): string | undefined {
  const fakeProcess = { env: { ...env }, argv: ['node', 'future-code', ...argv] } as unknown as NodeJS.Process;
  const truthy = (v: string | undefined) => v !== undefined && v !== '' && v !== '0' && v !== 'false';
  initializeEntrypoint(fakeProcess, truthy)(isNonInteractive);
  return fakeProcess.env.FUTURE_CODE_ENTRYPOINT;
}

test('a non-interactive child inheriting FUTURE_CODE_ENTRYPOINT=cli re-derives sdk-cli identity', () => {
  assert.equal(runEntry({ FUTURE_CODE_ENTRYPOINT: 'cli' }, true), 'sdk-cli',
    'headless -p spawned from a CLI session must run as sdk-cli or standaloneGoal never arms');
});

test('an interactive child inheriting FUTURE_CODE_ENTRYPOINT=cli keeps its identity', () => {
  assert.equal(runEntry({ FUTURE_CODE_ENTRYPOINT: 'cli' }, false), 'cli');
});

test('explicit launcher markers keep their identity in non-interactive mode', () => {
  for (const marker of ['local-agent', 'sdk-ts', 'sdk-py', 'mcp', 'future-desktop', 'future-code-github-action']) {
    assert.equal(runEntry({ FUTURE_CODE_ENTRYPOINT: marker }, true), marker,
      `${marker} must not be overwritten`);
  }
});

test('unset entrypoint still derives from interactive status', () => {
  assert.equal(runEntry({}, true), 'sdk-cli');
  assert.equal(runEntry({}, false), 'cli');
});
