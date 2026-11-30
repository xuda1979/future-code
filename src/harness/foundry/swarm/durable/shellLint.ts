/** Shell-safety linting for commands before they run.
 *
 * Gap: an env dump dropped a URL at the first `&` because nobody quoted it;
 * long commands arrived with divergent lengths after transport. This linter
 * flags the observed failure classes: unquoted shell metacharacters, unquoted
 * expansions, unterminated quotes, and command-length divergence from
 * expectation. Advisory only — it never blocks; the caller decides.
 * Domain-free: pure string analysis, no I/O, no execution. */
export interface LintFinding {
  /** 1 = will silently corrupt (unquoted &), 2 = likely bug, 3 = style. */
  severity: 1 | 2 | 3;
  line: number;
  rule: string;
  message: string;
}

export interface LintOptions {
  /** When given, flag if the command's byte length diverges. */
  expectedBytes?: number;
}

const MAX_LINE_BYTES = 4096;

/** Lint a shell command string. Pure: no I/O, no execution. */
export function lintShellCommand(command: string, options: LintOptions = {}): LintFinding[] {
  const findings: LintFinding[] = [];
  const lines = command.split("\n");
  // Active heredoc: the delimiter we are waiting for, or null.
  let heredoc: string | null = null;
  let heredocDash = false;
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    if (heredoc !== null) {
      // Heredoc body lines and the terminator are data, never commands.
      const candidate = heredocDash ? rawLine.replace(/^\t+/, "") : rawLine;
      if (candidate === heredoc) heredoc = null;
      continue;
    }
    const line = stripComments(rawLine);
    if (line.trim().length === 0) continue;
    const lineNo = index + 1;
    if (Buffer.byteLength(rawLine) > MAX_LINE_BYTES) {
      findings.push({ severity: 2, line: lineNo, rule: "line-too-long",
        message: `line exceeds ${MAX_LINE_BYTES} bytes; long lines are mangled by some transports` });
    }
    const scan = scanLine(line, lineNo, findings);
    if (scan.heredoc !== undefined) {
      heredoc = scan.heredoc;
      heredocDash = scan.heredocDash;
    }
  }
  if (options.expectedBytes !== undefined) {
    const actual = Buffer.byteLength(command);
    if (actual !== options.expectedBytes) {
      findings.push({ severity: 1, line: 0, rule: "length-divergence",
        message: `command is ${actual} bytes, expected ${options.expectedBytes}; payload was truncated or padded in transit` });
    }
  }
  return findings;
}

/** Build a safe environment dump: shell-quoted KEY=VALUE assignments whose
 * values survive special characters like &, |, ; and $. */
export function safeEnvDump(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
    .sort()
    .join("\n") + "\n";
}

/** POSIX single-quote: the only quoting that needs no escaping of shell
 * metacharacters. A literal ' becomes '\'' . */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface LineScan {
  heredoc?: string;
  heredocDash: boolean;
}

/** One pass over a line with real shell quote semantics:
 * inside single quotes everything is literal (including backslash); inside
 * double quotes backslash escapes; outside both, backslash escapes. */
function scanLine(line: string, lineNo: number, findings: LintFinding[]): LineScan {
  const result: LineScan = { heredocDash: false };
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inSingle) {
      if (c === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (c === "\\") { i++; continue; }
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "'") { inSingle = true; continue; }
    if (c === '"') { inDouble = true; continue; }
    if (c === "\\" && i + 1 < line.length) { i++; continue; }
    if (c === "&" && line[i - 1] !== ">" && line[i + 1] !== "&") {
      findings.push({ severity: 1, line: lineNo, rule: "unquoted-ampersand",
        message: "unquoted & backgrounds the command and drops the rest of the URL/argument; quote the argument" });
    } else if (c === "|" && line[i + 1] !== "|") {
      findings.push({ severity: 2, line: lineNo, rule: "unquoted-pipe",
        message: "unquoted | pipes into an unexpected consumer; wrap the value in single quotes" });
    } else if (c === ";") {
      findings.push({ severity: 2, line: lineNo, rule: "unquoted-semicolon",
        message: "unquoted ; splits the command; quote the argument" });
    } else if (c === "<" && line[i + 1] === "<") {
      const heredoc = parseHeredoc(line, i);
      if (heredoc !== undefined) {
        result.heredoc = heredoc.delimiter;
        result.heredocDash = heredoc.dash;
        i = heredoc.endIndex;
      } else {
        i++; // herestring or malformed; skip the second <
      }
    } else if (c === "$" && line[i - 1] !== "\\" ) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(line.slice(i + 1));
      if (match !== null) {
        findings.push({ severity: 2, line: lineNo, rule: "unquoted-expansion",
          message: `$${match[1]} is unquoted; a value containing spaces or globs splits the command — wrap it in double quotes` });
        i += match[1].length;
      }
    }
  }
  if (inSingle || inDouble) {
    findings.push({ severity: 1, line: lineNo, rule: "unterminated-quote",
      message: inSingle
        ? "unterminated single quote; the rest of the script is being swallowed"
        : "unterminated double quote; the rest of the script is being swallowed" });
  }
  return result;
}

/** Parse a heredoc introducer starting at the first < of <<. */
function parseHeredoc(line: string, start: number): { delimiter: string; dash: boolean; endIndex: number } | undefined {
  let i = start + 2;
  let dash = false;
  if (line[i] === "-") { dash = true; i++; }
  const quote = line[i];
  let delimiter: string;
  if (quote === "'" || quote === '"') {
    const close = line.indexOf(quote, i + 1);
    if (close === -1) return undefined;
    delimiter = line.slice(i + 1, close);
    i = close + 1;
  } else {
    const match = /^[A-Za-z0-9_]+/.exec(line.slice(i));
    if (match === null) return undefined;
    delimiter = match[0];
    i += match[0].length;
  }
  if (delimiter.length === 0) return undefined;
  return { delimiter, dash, endIndex: i - 1 };
}

function stripComments(line: string): string {
  let inSingle = false, inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inSingle) { if (c === "'") inSingle = false; continue; }
    if (inDouble) { if (c === "\\") { i++; continue; } if (c === '"') inDouble = false; continue; }
    if (c === "'") { inSingle = true; continue; }
    if (c === '"') { inDouble = true; continue; }
    if (c === "\\" && i + 1 < line.length) { i++; continue; }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}
