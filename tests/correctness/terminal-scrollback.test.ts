// Regression: the renderer's main-screen full reset must repaint the visible
// screen WITHOUT erasing native scrollback (CSI 3J). A routine damage-recovery
// reset previously serialized ESC[2J ESC[3J ESC[H, which VTE/kitty/alacritty and
// tmux honour by dropping all history above the viewport — so users on Linux
// could no longer scroll up to see earlier output. macOS Terminal.app ignores
// CSI 3J, which is why the bug appeared platform-specific.
//
// Guard both layers:
//  1. getClearScreenSequence() omits CSI 3J.
//  2. writeDiffToTerminal() uses getClearScreenSequence() for clearTerminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./terminal-scrollback-loader.mjs', import.meta.url);

const { getClearTerminalSequence, getClearScreenSequence } = await import(
  '../../src/ink/clearTerminal.ts'
);
const { writeDiffToTerminal } = await import('../../src/ink/terminal.ts');
const { ERASE_SCROLLBACK } = await import('../../src/ink/termio/csi.ts');

const ESC_2J = '\x1b[2J';
const ESC_3J = '\x1b[3J';
const ESC_H = '\x1b[H';

test('getClearScreenSequence clears the viewport but preserves scrollback', () => {
  const seq = getClearScreenSequence();
  assert.equal(seq, ESC_2J + ESC_H, 'visible-screen clear must not include CSI 3J');
  assert.ok(!seq.includes(ESC_3J), 'must not erase native scrollback');
});

test('getClearTerminalSequence still offers an explicit scrollback wipe', () => {
  // The explicit-wipe API is retained for callers that truly mean "nuke
  // history"; only the renderer stops using it.
  assert.ok(
    ERASE_SCROLLBACK === ESC_3J,
    'ERASE_SCROLLBACK constant is CSI 3J',
  );
  assert.ok(
    getClearTerminalSequence().includes(ESC_3J),
    'explicit clear still includes CSI 3J on non-legacy terminals',
  );
});

test('writeDiffToTerminal serializes a clearTerminal patch without CSI 3J', () => {
  let out = '';
  const terminal = {
    stdout: { write: (s: string) => { out += s; return true; } },
    stderr: { write: () => true },
  } as unknown as { stdout: { write: (s: string) => boolean }; stderr: { write: () => boolean } };

  const diff = [
    { type: 'clearTerminal' as const, reason: 'offscreen' as const },
    { type: 'stdout' as const, content: 'hello' },
  ];

  // skipSyncMarkers=true keeps the assertion independent of DEC-2026 support.
  writeDiffToTerminal(terminal as never, diff as never, true);

  assert.ok(!out.includes(ESC_3J), `serialized diff must not erase scrollback: ${JSON.stringify(out)}`);
  assert.ok(out.includes(ESC_2J), 'serialized diff still clears the visible screen');
  assert.ok(out.endsWith('hello'), 'repaint content follows the clear');
});
