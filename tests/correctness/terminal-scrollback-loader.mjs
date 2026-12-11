// Minimal loader so the Ink diff serializer can be exercised without the
// full app graph: map internal `.js` specifiers to `.ts` and stub only the
// modules that pull in heavy side effects (config/network/auth).
import { existsSync } from 'node:fs';

const ENV_STUB =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const env = { terminal: process.env.TERM_PROGRAM ?? "", isCI: false };',
  );

// osc.ts pulls in execFileNoThrow → execFileNoThrowPortable.ts, which uses
// `using` (explicit resource management) that --experimental-strip-types
// cannot parse. The serializer only calls link() for hyperlink patches, which
// this test does not exercise, so a no-op stub is faithful here.
const OSC_STUB =
  'data:text/javascript,' +
  encodeURIComponent('export const link = (uri) => "";');

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? '';
  // Ink diff serializer only needs the termio/clearTerminal/env primitives;
  // stub the config/auth/network machinery that terminal.ts drags in.
  if (/(^|\/)utils\/env\.js$/.test(specifier) || specifier === './env.js') {
    return { url: ENV_STUB, shortCircuit: true };
  }
  if (/\/termio\/osc\.js$/.test(specifier) || specifier === './osc.js') {
    return { url: OSC_STUB, shortCircuit: true };
  }
  // Resolve internal `.js` specifiers to their `.ts` source when the sibling
  // exists, so `--experimental-strip-types` can compile them.
  if (parent.includes('/src/') && specifier.endsWith('.js')) {
    const asTs = new URL(specifier.replace(/\.js$/, '.ts'), parent);
    if (existsSync(asTs)) return { url: asTs.href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
