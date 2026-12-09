/**
 * Pure command builders for the Huanxin MCP tools.
 *
 * Kept separate from the MCP server so they can be unit-tested without a
 * daemon. All user-supplied strings are quoted exactly once, for a POSIX
 * (bash/zsh) shell running inside the env. Never interpolate unquoted input.
 */

/** Single-quote a value for POSIX sh: wrap in '…' and escape embedded '. */
export function shquote(value: string): string {
  if (typeof value !== "string") throw new Error("shquote expects a string");
  if (value.includes("\u0000")) throw new Error("NUL byte in argument");
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ShellScriptOptions {
  /** Working directory to cd into before running (optional). */
  cwd?: string;
  /** Environment assignments such as { FOO: "bar" }. */
  env?: Record<string, string>;
}

/**
 * Wrap an arbitrary shell command so the daemon can recover the exact exit
 * status: `sh -c '<cmd>'` runs it; the outer echo prints `__TAG_DONE__=$?`.
 * We rely on the daemon reporting the last line's exit status via commandStatus,
 * so this wrapper guarantees that status is the command's, not the echo's.
 */
export function buildShellCommand(command: string, opts: ShellScriptOptions = {}): string {
  const parts: string[] = [];
  if (opts.cwd !== undefined) parts.push(`cd ${shquote(opts.cwd)}`);
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid env var name ${JSON.stringify(k)}`);
      parts.push(`export ${k}=${shquote(v)}`);
    }
  }
  parts.push(`bash -lc ${shquote(command)}`);
  return parts.join(" && ");
}

/**
 * Build a command that runs `code` with the given interpreter over stdin,
 * so the code never has to be shell-quoted or written to a temp file.
 * Supported: python3, node, bash.
 */
export function buildCodeCommand(code: string, interpreter: "python3" | "node" | "bash"): string {
  if (typeof code !== "string" || code.length === 0) throw new Error("code is empty");
  const bin = interpreter === "python3" ? "python3" : interpreter === "node" ? "node" : "bash";
  // Heredoc quoted delimiter => no shell expansion inside the program body.
  return `${bin} - <<'__FUTURE_CODE_PROGRAM__'\n${code}\n__FUTURE_CODE_PROGRAM__`;
}

/**
 * Build Python source that runs a shell command inside the env via the
 * persistent Jupyter kernel's `subprocess` — the fast path for `run_shell`.
 *
 * Why: the daemon's in-page xterm shell is ~27 s per command (it waits on the
 * terminal surface), while a kernel subprocess is ~0.35 s (verified live on
 * ASI1 2026-12-09). The last expression `_r.returncode` becomes the kernel's
 * execute_result, so the caller reads the exit status from `res.result` with
 * zero marker parsing (stream output stays clean in `res.output`).
 *
 * `command` is JSON-encoded into a Python string literal: the JSON string
 * grammar is a safe subset of Python's for shell text, so no quoting pitfalls.
 * The `!` in JSON.stringify never produces a bogus escape for shell input.
 */
export function buildShellViaKernelCode(command: string, cwd?: string): string {
  if (typeof command !== "string") throw new Error("command must be a string");
  const cwdLit = cwd !== undefined ? JSON.stringify(cwd) : "None";
  const cmdLit = JSON.stringify(command);
  return [
    "import subprocess as _sp, sys as _sys",
    `_r = _sp.run(${cmdLit}, shell=True, capture_output=True, text=True, cwd=${cwdLit})`,
    "_sys.stdout.write(_r.stdout)",
    "_sys.stderr.write(_r.stderr)",
    "_sys.stdout.flush()",
    "_sys.stderr.flush()",
    "_r.returncode",
  ].join("\n");
}

/** Wrap text as `base64 -d > file`, so binary/large content is written intact. */
export function buildWriteFileCommand(path: string, contentBase64: string): string {
  if (!contentBase64) throw new Error("content is empty");
  return `mkdir -p ${shquote(dirname(path))} && printf %s ${shquote(contentBase64)} | base64 -d > ${shquote(path)}`;
}

/**
 * Build a command that base64-encodes a file for lossless read-back.
 * `pipefail` makes a missing/unreadable path fail the whole pipeline, so the
 * daemon-reported exit status is nonzero instead of being masked by base64/tr
 * succeeding on empty input.
 */
export function buildReadFileCommand(path: string, maxBytes: number): string {
  const lim = Math.max(1, Math.floor(maxBytes));
  // `head -c` bounds the stream before base64 so we never over-fetch.
  return `set -o pipefail; head -c ${lim} ${shquote(path)} | base64 | tr -d '\\n'`;
}

/** Decode the base64 payload produced by buildReadFileCommand.
 * Whitespace is daemon/terminal capture noise; anything outside the base64
 * alphabet (or a bad length) means the payload is corrupt. An empty payload
 * is a valid empty file. */
export function decodeBase64Payload(
  output: string,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  const b64 = output.replace(/\s+/g, "");
  if (b64 === "") return { ok: true, bytes: Buffer.alloc(0) };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    return {
      ok: false,
      reason: `daemon returned a malformed base64 payload (${b64.length} chars)`,
    };
  }
  return { ok: true, bytes: Buffer.from(b64, "base64") };
}

/** Minimal POSIX dirname that works without external binaries. */
export function dirname(path: string): string {
  const p = path.replace(/\/+$/, "");
  const i = p.lastIndexOf("/");
  if (i <= 0) return "/";
  return p.slice(0, i);
}
