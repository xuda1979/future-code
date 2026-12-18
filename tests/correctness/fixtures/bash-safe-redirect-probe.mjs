// Probe: classify shell commands with the real production read-only validator.
// Run under bun (the repo toolchain) so the TS import chain loads natively.
// Prints one JSON line: {"results": [{"command","behavior","allowed"}]}.
import { checkReadOnlyConstraints } from '../../../src/tools/BashTool/readOnlyValidation.ts'

const commands = [
  // Positives: safe 2>/dev/null redirect followed by a command separator with
  // no intervening space. These are read-only and must classify as allow.
  'cat a.json 2>/dev/null; echo hi',
  'cat a.json 2>/dev/null;echo hi',
  'cat a.json 2>/dev/null || true',
  'cat a.json 2>/dev/null|grep x',
  'cat a.json 2>/dev/null && echo hi',
  'cat a.json 2>/dev/null',
  'ls 2>/dev/null; pwd 2>/dev/null',
  'grep -n x f 2>/dev/null; echo done',
  // Negatives: must NOT be allowed (real writes / prefix-match traps / unsafe).
  'echo hi > /dev/nullo',
  'echo hi > /dev/null.py',
  'echo hi > /dev/null*',
  'echo hi > /tmp/real.txt; cat f',
  'rm -rf /tmp/x 2>/dev/null; echo',
  'cat a.json 2>/dev/null > /tmp/out',
  'echo hi 2>/dev/null >> /tmp/log',
  'curl http://x 2>/dev/null; echo',
]

const results = commands.map(command => {
  const r = checkReadOnlyConstraints({ command }, false)
  return { command, behavior: r.behavior, allowed: r.behavior === 'allow' }
})

process.stdout.write(JSON.stringify({ results }) + '\n')
