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
 * Wrap an arbitrary shell command so the daemon reports the command's own exit
 * status: the parts (cd, exports, the `bash -c '…'` invocation) are joined
 * with `&&`, so the LAST command's status — the one the daemon reports via
 * commandStatus — is the command's, not a wrapper's. Every interpolated value
 * is single-quoted by shquote exactly once.
 *
 * NON-LOGIN (`bash -c`, not `bash -lc`): the daemon's interactive xterm shell
 * is ALREADY a fully-initialized login shell — it inherited the full Ascend
 * toolkit PATH, `python3` (3.11.13), ASCEND_HOME_PATH and LD_LIBRARY_PATH from
 * the platform's environment. Re-sourcing /etc/profile + ~/.bash_profile on
 * every command with `-l` cost 23.4s real / 44s user CPU per call (measured
 * live on ASI4 2026-12-12: `bash -lc true` = 23.4s vs `bash -c echo` = 2.7s),
 * a ~10x slowdown on every run_shell/run_code/read_file/write_file fallback.
 * Inheritance gives the same PATH/vars with none of that startup cost. A
 * command that genuinely needs a re-sourced login env can still call
 * `bash -lc …` itself explicitly.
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
  parts.push(`bash -c ${shquote(command)}`);
  return parts.join(" && ");
}

/**
 * Build a command that runs `code` with the given interpreter.
 * Supported: python3, node, bash.
 *
 * C-107xx (2026-12-14, ASI3 permanent-jam root fix): the payload is delivered
 * as a SINGLE-LINE base64 blob decoded into a temp file, NOT a multi-line
 * heredoc. The old `${bin} - <<'DELIM'\n…\nDELIM` form wedged the Huanxin
 * train-dev shell permanently: over the in-page xterm transport a command is
 * typed as literal lines, so any lost/split/clipped closing-delimiter line
 * left the interactive shell sitting at a `>` heredoc-continuation prompt
 * waiting on stdin forever. Every later command then queued behind it
 * (pendingRequestCount pinned at cap, lastCommandCompletedAt=null), the
 * container PTY went idle, the platform dropped the websocket (已断开), and a
 * local daemon restart just re-attached to the same broken server-side PTY.
 * A single line has no continuation state, so it can never wedge the shell;
 * the code is base64 (no shell expansion, no quoting pitfalls), and the exit
 * status is the interpreter's. A subshell `( exit $rc )` returns that status
 * WITHOUT terminating the interactive shell if this ever runs at a live
 * prompt. Cleanup is best-effort and never alters the reported status.
 */
export function buildCodeCommand(code: string, interpreter: "python3" | "node" | "bash"): string {
  if (typeof code !== "string" || code.length === 0) throw new Error("code is empty");
  const bin = interpreter === "python3" ? "python3" : interpreter === "node" ? "node" : "bash";
  // base64 keeps the whole program on one physical line. GNU and BSD/macOS
  // base64 both accept `-d`; the box (Ascend Linux) has GNU coreutils.
  const b64 = Buffer.from(code, "utf8").toString("base64");
  const tmp = `"${"${TMPDIR:-/tmp}"}/__fc_prog.$$.${Date.now().toString(36)}"`;
  return [
    `__fc_tmp=${tmp}`,
    `printf %s ${shquote(b64)} | base64 -d > "$__fc_tmp"`,
    `{ ${bin} "$__fc_tmp"; __fc_rc=$?; }`,
    `rm -f "$__fc_tmp" 2>/dev/null`,
    `( exit \${__fc_rc:-1} )`,
  ].join(" && ");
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
  // Exception-safe: subprocess.run RAISES on a bad cwd (FileNotFoundError/
  // PermissionError) BEFORE `_r` exists, so the old code's final `_r.returncode`
  // never evaluated — the cell errored, the worker still resolved ok:true (idle)
  // with no result, and the caller saw status:null → ok:true for a command that
  // NEVER RAN (silent false success). Wrap in try/except and ALWAYS end with the
  // bare `_rc` expression so the kernel execute_result is a real status: nonzero
  // + an ERROR line on the exception path, `_r.returncode` otherwise.
  return [
    "import subprocess as _sp, sys as _sys",
    "_rc = 1",
    "try:",
    `    _r = _sp.run(${cmdLit}, shell=True, capture_output=True, text=True, cwd=${cwdLit})`,
    "except Exception as _e:",
    "    _sys.stderr.write('ERROR: ' + str(_e) + '\\n')",
    "else:",
    "    _sys.stdout.write(_r.stdout)",
    "    _sys.stderr.write(_r.stderr)",
    "    _rc = _r.returncode",
    "_sys.stdout.flush()",
    "_sys.stderr.flush()",
    "_rc",
  ].join("\n");
}

/**
 * Build Python source that runs a program (`code`) with the given interpreter
 * as a subprocess INSIDE the persistent Jupyter kernel — the fast path for
 * `run_code` (~0.35s) instead of the daemon's in-page xterm shell (~27s, and
 * serialized behind a lock that a long shell/training command can hold for
 * minutes). The subprocess keeps the kernel namespace clean (no variable
 * leakage into the kernel), so `run_code` stays semantically a fresh program.
 *
 * The last expression `_p.returncode` becomes the kernel execute_result, so the
 * caller reads the exit status from `res.result` with no marker parsing.
 */
export function buildProgramViaKernelCode(
  code: string,
  interpreter: "python3" | "node" | "bash",
  cwd?: string,
): string {
  if (typeof code !== "string" || code.length === 0) throw new Error("code is empty");
  const bin = interpreter === "node" ? "node" : interpreter === "bash" ? "bash" : "python3";
  const cwdLit = cwd !== undefined ? JSON.stringify(cwd) : "None";
  const codeLit = JSON.stringify(code);
  // Exception-safe like buildShellViaKernelCode: a bad cwd makes subprocess.run
  // raise before `_p` exists, so the old final `_p.returncode` never evaluated
  // and the caller got status:null → ok:true for a program that never ran.
  // Always end with the bare `_rc` status expression.
  return [
    "import subprocess as _sp, sys as _sys",
    "_rc = 1",
    "try:",
    `    _p = _sp.run(${JSON.stringify(bin)}, input=${codeLit}, shell=False, capture_output=True, text=True, cwd=${cwdLit})`,
    "except Exception as _e:",
    "    _sys.stderr.write('ERROR: ' + str(_e) + '\\n')",
    "else:",
    "    _sys.stdout.write(_p.stdout)",
    "    _sys.stderr.write(_p.stderr)",
    "    _rc = _p.returncode",
    "_sys.stdout.flush()",
    "_sys.stderr.flush()",
    "_rc",
  ].join("\n");
}

/**
 * Build Python source that reads up to `maxBytes` of a file and writes its
 * base64 to stdout — the fast path for `read_file`. The last expression is the
 * exit status (0 ok, 1 error), mirroring the shell version's contract so the
 * caller decodes the same base64 payload either way.
 */
export function buildReadFileViaKernelCode(path: string, maxBytes: number): string {
  const lim = Math.max(1, Math.floor(maxBytes));
  return [
    "import sys as _sys, base64 as _b64",
    "try:",
    `    with open(${JSON.stringify(path)}, 'rb') as _f: _data = _f.read(${lim})`,
    "except Exception as _e:",
    "    _sys.stderr.write('ERROR: ' + str(_e)); _sys.stdout.flush(); _sys.stderr.flush(); 1",
    "else:",
    "    _sys.stdout.write(_b64.b64encode(_data).decode()); _sys.stdout.flush(); 0",
  ].join("\n");
}

/**
 * Build Python source that writes base64-decoded content to `path` (creating
 * parent dirs) — the fast path for `write_file`. The last expression is the
 * exit status (0 ok, 1 error).
 */
export function buildWriteFileViaKernelCode(path: string, contentBase64: string): string {
  // Empty content is legitimate (create/truncate-to-empty); b64decode("") is b"".
  return [
    "import sys as _sys, base64 as _b64, os as _os",
    "try:",
    `    _p = ${JSON.stringify(path)}`,
    "    _d = _os.path.dirname(_p)",
    "    if _d: _os.makedirs(_d, exist_ok=True)",
    `    with open(_p, 'wb') as _f: _f.write(_b64.b64decode(${JSON.stringify(contentBase64)}))`,
    "except Exception as _e:",
    "    _sys.stderr.write('ERROR: ' + str(_e)); _sys.stdout.flush(); _sys.stderr.flush(); 1",
    "else:",
    "    _sys.stdout.flush(); 0",
  ].join("\n");
}

/** Wrap text as `base64 -d > file`, so binary/large content is written intact. */
export function buildWriteFileCommand(path: string, contentBase64: string): string {
  // Empty content is legitimate (create/truncate-to-empty): printf %s '' | base64 -d
  // still creates/truncates the file to zero bytes.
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

/** Sentinel line carrying the authoritative byte size, emitted AFTER the
 * base64 body so it survives viewport capture (the tail is always visible;
 * the head of a long payload scrolls off). */
const SIZE_SENTINEL = "__FCHXSZ__";

/**
 * Build a single shell command that emits the base64 of up to `maxBytes` of a
 * file FOLLOWED by an authoritative size sentinel line:
 *
 *   <base64 with newlines stripped>
 *   __FCHXSZ__:<size>
 *
 * The daemon xterm capture only reads the visible viewport (~a few KB), so a
 * single-line multi-KB base64 can be truncated from the TOP (the live failure:
 * `malformed base64 payload (4609 chars)`, length not a multiple of 4). Putting
 * the size at the END means the sentinel always survives; the caller compares
 * the captured base64 against `ceil(min(size,maxBytes)/3)*4` and, on any
 * mismatch, re-reads in viewport-safe chunks (buildReadFileChunkCommand).
 * Small files that fit the viewport still complete in ONE round-trip — no
 * extra size probe — so the common case keeps its latency.
 *
 * `pipefail` + the command substitution `&&` make a missing/unreadable path
 * fail the whole command (nonzero status) instead of printing a clean-empty
 * payload that would masquerade as a zero-byte file.
 */
export function buildReadFileSizedCommand(path: string, maxBytes: number): string {
  const lim = Math.max(1, Math.floor(maxBytes));
  const q = shquote(path);
  return (
    `set -o pipefail; __hx_b=$(head -c ${lim} ${q} | base64 | tr -d '\\n') && ` +
    `printf '%s\\n${SIZE_SENTINEL}:%s\\n' "$__hx_b" "$(wc -c < ${q})"`
  );
}

/** Split a buildReadFileSizedCommand result into its size and base64 body.
 * Returns null when the sentinel is absent (e.g. capture dropped it). */
export function parseSizedRead(output: string): { size: number; b64: string } | null {
  const lines = output.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(new RegExp(`^${SIZE_SENTINEL}:(\\d+)$`));
    if (m) {
      const b64 = lines.slice(0, i).join("").replace(/\s+/g, "");
      return { size: Number(m[1]), b64 };
    }
  }
  return null;
}

/**
 * Build a command that base64-encodes ONE byte range [offset, offset+length)
 * of a file. The shell fallback (daemon xterm) only captures the terminal
 * viewport (~a few KB), so a single-line multi-KB base64 payload gets its head
 * scrolled off and returns a truncated suffix (length % 4 != 0 — the observed
 * live failure). Reading bounded chunks keeps each payload inside the capture
 * window; each chunk's base64 is a multiple of 4 chars, so it decodes cleanly
 * and the caller verifies the concatenated length against the authoritative
 * size.
 */
export function buildReadFileChunkCommand(path: string, offset: number, length: number): string {
  const off = Math.max(0, Math.floor(offset));
  const len = Math.max(1, Math.floor(length));
  // `tail -c +N` is 1-based; skip `off` bytes then take `len`.
  return `set -o pipefail; tail -c +${off + 1} ${shquote(path)} | head -c ${len} | base64 | tr -d '\\n'`;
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

/** Sentinel line emitted after a captured command's output. Carries the real
 * exit status, the captured (possibly capped) byte size, and the temp-file path. */
const OUT_SENTINEL = "__HXOUT__";

/**
 * Upper bound on bytes written to the capture temp file per call. Bounds a
 * runaway producer (`cat /dev/zero`, `yes`) that, on the shared training disk's
 * /tmp, could otherwise fill the filesystem and kill long-running jobs. Real
 * command output virtually always fits, so read_file recovers it in full; only
 * a >8 MiB flood is capped (and honestly flagged `capped`).
 */
export const CAPTURE_CAP_BYTES = 8 * 1024 * 1024;

/**
 * How many trailing bytes of the capture file to push to the xterm. The daemon
 * viewport captures only its last ~4.6 KB, so 8 KB comfortably fills it while
 * avoiding pushing a multi-MB file through the browser terminal for content the
 * viewport discards (measured ~+1.1s speedup ceiling on large output).
 */
const TAIL_PUSH_BYTES = 8 * 1024;

/**
 * Build a command that runs `command` with its combined stdout+stderr captured
 * to a temp file, then pushes only the TAIL of that file (TAIL_PUSH_BYTES) and
 * emits a tail sentinel line:
 *
 *   <last TAIL_PUSH_BYTES of captured output, file itself capped at CAPTURE_CAP_BYTES>
 *   __HXOUT__:<exitStatus>:<capturedBytes>:<tempPath>
 *
 * Why: the daemon's in-page xterm capture reads only the visible viewport
 * (~4.6 KB, the TAIL), so a 400-line command silently returns only its last
 * ~38 lines while the tool reports truncated:false (verified live on ASI2
 * 2026-12-13). Capturing to a file + emitting a sentinel at the END means the
 * caller always knows the true output size and where the full output lives, so
 * it can mark truncated:true and let the model read the rest via read_file
 * instead of being handed silently-incomplete output.
 *
 * Bounded + status-preserving: the produced stream flows through
 * `head -c CAP` (keeps the FIRST CAP bytes on disk) into `cat >/dev/null`
 * (drains the REST to EOF), so a runaway producer is NEVER killed by SIGPIPE
 * mid-run (a training command must not die because its log is large). The
 * producer's own exit status is captured to a side file BEFORE the pipeline
 * swallows it, so the sentinel reports the real status, not the wrapper's 0.
 * Stale captures (>1h) are GC'd opportunistically via a detached, fd-redirected
 * find that never blocks or holds the shell.
 */
export function buildCapturedCommand(
  command: string,
  opts: ShellScriptOptions = {},
  capBytes = CAPTURE_CAP_BYTES,
): string {
  const cap = Math.max(1024, Math.floor(capBytes));
  const parts: string[] = [];
  if (opts.cwd !== undefined) parts.push(`cd ${shquote(opts.cwd)}`);
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid env var name ${JSON.stringify(k)}`);
      parts.push(`export ${k}=${shquote(v)}`);
    }
  }
  // Detached GC: double-forked subshell, all fds redirected, so it never holds
  // the daemon shell open nor blocks the capture pipeline.
  // The trailing `;` separates the detached subshell from the next command
  // (a `&`-launched subshell is not itself a statement terminator).
  const gc = `( find "\${TMPDIR:-/tmp}" -maxdepth 1 -name '.hxcap.*' -mmin +60 -type f -delete >/dev/null 2>&1 </dev/null & );`;
  // Run the command with combined output; status is captured to a side file.
  const runCmd = `bash -c ${shquote(command)} 2>&1`;
  // Braces keep the internal `;` sequence from breaking the `&&` gating on
  // cd/export; a cd failure short-circuits the whole capture block.
  //
  // DEGRADE GRACEFULLY when mktemp fails (unwritable/full/read-only /tmp): the
  // command MUST still run — this wrapper is the only daemon-shell path, so a
  // `/tmp` problem must not skip the command. In that branch we run it directly
  // and emit a sentinel with path `-`, which the caller maps to
  // truncated:true/truncatedUnknown (it cannot prove completeness without a
  // file). Without this, the earlier `mktemp && …` shape silently swallowed
  // every command on a broken /tmp while reporting exit 0.
  // Consumer that reads stdin and writes AT MOST `cap` bytes to stdout, then we
  // drain the rest to EOF. It MUST flush each chunk eagerly (not block-buffer):
  // when the producer leaves a detached straggler holding the pipe write-end,
  // EOF never arrives, so a block-buffered `head` would hold the foreground
  // bytes in its stdio buffer and we'd read back an empty capture (proven live:
  // plain `head -c` returns 0 bytes until the straggler exits, while eager
  // consumers return the foreground bytes immediately). `perl sysread/syswrite`
  // is unbuffered and cap-exact on BOTH the Linux daemon (GNU coreutils 8.32)
  // and the macOS host; `stdbuf -o0 head` is the eager fallback where stdbuf
  // exists; plain `head` is the last resort (correct only without a straggler).
  // A read error is distinct from EOF. A failed or short write must also
  // return nonzero so the shell never acknowledges a partial capture.
  const reader =
    `binmode(STDIN);binmode(STDOUT);my $left=${cap};while($left>0){` +
    `my $r=sysread(STDIN,my $b,$left<65536?$left:65536);exit 1 unless defined $r;last if $r==0;` +
    `my $w=syswrite(STDOUT,$b);exit 1 unless defined($w) && $w==$r;$left-=$r}`;
  parts.push(
    `{ ${gc} ` +
      `__hx_o=$(mktemp "\${TMPDIR:-/tmp}/.hxcap.XXXXXX" 2>/dev/null); ` +
      `if [ -n "$__hx_o" ] && [ -f "$__hx_o" ]; then ` +
      // Choose the eager, cap-respecting consumer (see `reader` rationale).
      `__hx_cap() { head -c ${cap}; }; ` +
      `if command -v perl >/dev/null 2>&1; then __hx_cap() { perl -e ${shquote(reader)} 2>/dev/null; }; ` +
      `elif command -v stdbuf >/dev/null 2>&1; then __hx_cap() { stdbuf -o0 head -c ${cap}; }; fi; ` +
      // Run the producer→capper pipeline DETACHED off the tty and signal
      // completion via the status side-file, NOT via pipe EOF. Rationale: a
      // command that leaves a detached background child (`cd X && job & disown`
      // — the training-launch pattern) backgrounds the whole `cd … && job`
      // LIST, so that subshell inherits fd1=pipe and holds the write-end for the
      // job's lifetime; the pipeline then never sees EOF and the OLD blocking
      // form kept the daemon's SINGLE serial shell `busy` until the job exited
      // (hours → every later call starves and times out at waitMs+30s). The
      // producer writes `$__hx_o.st` the instant the FOREGROUND command exits,
      // so a straggler may keep draining into the detached pipeline. Equal
      // size samples can both precede the reader's first write. Wait for a
      // positive acknowledgment after EOF or the byte cap instead.
      `__hx_ready=$(mktemp "$__hx_o.ready.XXXXXX" 2>/dev/null) || __hx_ready=; ` +
      `( { { ${runCmd}; echo $? > "$__hx_o.st"; } | { __hx_cap > "$__hx_o" && [ -n "$__hx_ready" ] && printf 1 > "$__hx_ready"; cat >/dev/null; }; } >/dev/null 2>&1 </dev/null & ); ` +
      // Wait for a populated foreground status, then bound the separate wait
      // for capture. A detached child may hold the pipe open indefinitely.
      `__hx_i=0; while [ ! -s "$__hx_o.st" ] && [ $__hx_i -lt 60000 ]; do sleep 0.05; __hx_i=$(( __hx_i + 1 )); done; ` +
      `__hx_p=0; while [ ! -s "$__hx_ready" ] && [ $__hx_p -lt 20 ]; do sleep 0.05; __hx_p=$(( __hx_p + 1 )); done; ` +
      `__hx_s=$(cat "$__hx_o.st" 2>/dev/null); rm -f "$__hx_o.st" 2>/dev/null; ` +
      // Push only the TAIL to the xterm: the daemon captures the visible
      // viewport (last few KB), and read_file recovers the FULL output from
      // "$__hx_o" via outputPath. cat-ing the whole file pushes needless bytes
      // through the browser terminal/WebSocket (~+1.1s on multi-MB output,
      // measured live) for content the viewport then discards.
      // Keep the actual exit status and any visible bytes on a stalled reader.
      // The existing "-" sentinel tells the client completeness is unknown.
      `if [ ! -s "$__hx_ready" ]; then __hx_path=-; __hx_n=0; ` +
      `else rm -f -- "$__hx_ready"; __hx_path=$__hx_o; __hx_n=$(wc -c < "$__hx_o" 2>/dev/null | tr -d ' '); fi; ` +
      `tail -c ${TAIL_PUSH_BYTES} "$__hx_o"; ` +
      `printf '\\n${OUT_SENTINEL}:%s:%s:%s\\n' "$__hx_s" "$__hx_n" "$__hx_path"; ` +
      `else ` +
      `${runCmd}; __hx_s=$?; ` +
      `printf '\\n${OUT_SENTINEL}:%s:%s:%s\\n' "$__hx_s" 0 -; ` +
      `fi; }`,
  );
  return parts.join(" && ");
}

/** Split a buildCapturedCommand result into its exit status, authoritative
 * total byte size, temp-file path, and the captured (possibly tail-truncated)
 * output body. Returns null when the sentinel is absent (e.g. mktemp failed,
 * or the capture dropped the tail). */
export function parseCapturedOutput(
  output: string,
): { status: number; bytes: number; path: string; output: string } | null {
  // The path is the LAST field and the sentinel is written as its own line
  // (printf '...:%s:%s:%s\n'). Match to end-of-line, NOT \S+: a capture path
  // can legitimately contain spaces (e.g. a spaced $TMPDIR). With \S+ the path
  // was silently cut at the first space, handing the caller a bogus outputPath
  // to a file that does not exist (no recovery of viewport-truncated output).
  const re = new RegExp(`${OUT_SENTINEL}:(-?\\d+):(\\d+):([^\\r\\n]+)`, "g");
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((m = re.exec(output)) !== null) last = m;
  if (last === null) return null;
  const idx = output.lastIndexOf(last[0]);
  return {
    status: Number(last[1]),
    bytes: Number(last[2]),
    path: last[3],
    output: output.slice(0, idx),
  };
}

/** Minimal POSIX dirname that works without external binaries. */
export function dirname(path: string): string {
  const p = path.replace(/\/+$/, "");
  const i = p.lastIndexOf("/");
  if (i <= 0) return "/";
  return p.slice(0, i);
}
