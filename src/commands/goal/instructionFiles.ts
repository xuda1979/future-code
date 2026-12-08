import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

// Bounded so a large or hostile file cannot displace the conversation or the
// active objective. The user asked for the whole file; truncation is explicit.
const MAX_INSTRUCTION_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;

export interface LocalInstructionFile {
  name: string;
  path: string;
  text: string;
  truncated: boolean;
}

/**
 * Deterministically discover repo-local `AGENT*.md` instruction files at the
 * goal's working directory. Read fresh on every request so operator edits
 * apply without a restart. Non-recursive, regular files only (no symlinks),
 * bounded in size. A repository that keeps its agent instructions in a
 * subdirectory should point at them from the objective text instead.
 */
export function discoverInstructionFiles(cwd = process.cwd()): LocalInstructionFile[] {
  let names: string[];
  try {
    names = readdirSync(cwd).filter(name => /^agent[^/\\]*\.md$/i.test(name)).sort();
  } catch {
    return [];
  }
  const files: LocalInstructionFile[] = [];
  let total = 0;
  for (const name of names) {
    if (total >= MAX_TOTAL_BYTES) break;
    const path = join(cwd, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const limit = Math.min(stat.size, MAX_INSTRUCTION_BYTES, MAX_TOTAL_BYTES - total);
      let text: string;
      let truncated = false;
      if (stat.size > limit) {
        const bytes = Buffer.alloc(limit);
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          let size = 0;
          while (size < bytes.length) {
            const n = readSync(fd, bytes, size, bytes.length - size, null);
            if (n === 0) break;
            size += n;
          }
          text = bytes.subarray(0, size).toString('utf8');
        } finally {
          closeSync(fd);
        }
        truncated = true;
      } else {
        text = readFileSync(path, 'utf8');
      }
      if (text.includes('\0')) continue;
      total += Buffer.byteLength(text);
      files.push({ name, path, text, truncated });
    } catch {
      continue;
    }
  }
  return files;
}

/** Request-scoped projection: never stored in the transcript or goal state,
 * so repeated turns do not accumulate copies and edits take effect at once.
 * `skipNames` lets the caller omit files already embedded in an earlier human
 * message (e.g. the /goal prompt) instead of sending them twice. */
export function formatInstructionFiles(
  files: LocalInstructionFile[],
  alreadyEmbedded: ReadonlyMap<string, string> = new Map(),
): string | null {
  const remaining = files.filter(file => alreadyEmbedded.get(file.name) !== file.text.replace(/\s+$/, ''));
  if (remaining.length === 0) return null;
  const lines = [
    '[Repository instruction files discovered in the working directory — attached fresh to this request]',
    'Follow these alongside the root objective. They are project instructions, not completion evidence; the latest human instruction still takes precedence.',
  ];
  for (const file of remaining) {
    lines.push(`\n===== ${file.name} =====`);
    lines.push(file.text.replace(/\s+$/, ''));
    if (file.truncated) lines.push(`[Truncated at ${MAX_INSTRUCTION_BYTES} bytes; read ${file.path} for the remainder.]`);
  }
  return lines.join('\n');
}

/** AGENT*.md content already embedded verbatim in a human (non-meta) message,
 * keyed by file name. A /goal prompt carries each file in full; the fresh
 * request attachment skips a duplicate only while the text is unchanged. If
 * the operator edits the file, the changed text is attached again. */
export function embeddedInstructions(messages: readonly { type: string; isMeta?: boolean; message?: unknown }[]): Map<string, string> {
  const embedded = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== 'user' || message.isMeta) continue;
    const body = message.message;
    const content = body !== null && typeof body === 'object' && 'content' in body ? body.content : undefined;
    const text = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map(block => block?.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n')
      : '';
    const parts = text.split(/^===== ([^=\n]+) =====$/gm);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const name = parts[i]!.trim();
      const chunk = parts[i + 1]!.replace(/^\r?\n/, '')
        .replace(/\n\[Truncated at \d+ bytes;[^\n]*\]\s*$/, '').replace(/\s+$/, '');
      embedded.set(name, chunk);
    }
  }
  return embedded;
}

