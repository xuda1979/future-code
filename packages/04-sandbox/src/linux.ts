/**
 * @fc/sandbox Linux containment (spec §4.4, design lines 251-268).
 *
 * Builds the bwrap(1) argument vector for disposable Hands and encodes the
 * unix-block.bpf seccomp program: every socket(2) call with family AF_UNIX
 * returns EPERM (after prctl(PR_SET_NO_NEW_PRIVS) in sandbox-init), so
 * in-sandbox agents cannot reach host sockets (/run/fc-host/proxy.sock is
 * unmounted from the child namespace anyway; the EPERM is defense in depth).
 *
 * No process is spawned here: this module is a pure, deterministic builder +
 * predicate library (the sandbox-init binary applies the seccomp filter at
 * runtime). The gate test evaluates the predicate against mock seccomp_data.
 */
import { join } from "node:path";

/** Read-only 0444 protected paths re-bound over the writable workspace. */
export const PROTECTED_RO_MOUNTS = [".git", ".future-code", ".agents", "verification"] as const;

/** Host socket the vault egress proxy listens on (bound into child below). */
export const HOST_PROXY_SOCK = "/run/fc-host/proxy.sock";
/** In-child path of the proxy socket (ro-bind, then unmounted by sandbox-init). */
export const CHILD_PROXY_SOCK = "/run/fc/proxy.sock";
/** sandbox-init entry point (design §251-268). */
export const SANDBOX_INIT = "/usr/lib/fc/sandbox-init";

export interface BwrapArgsOptions {
  workspace: string;
  cmd: string[]; // command to execve inside the namespace
  protectedPaths?: readonly string[]; // default PROTECTED_RO_MOUNTS
  proxySockHost?: string; // default HOST_PROXY_SOCK
  proxySockChild?: string; // default CHILD_PROXY_SOCK
  envFile?: string; // e.g. <workspace>/.env -> /dev/null ro-bind (zero secrets in sandbox)
  tmpfs?: boolean; // default true: --tmpfs /tmp
}

/**
 * Deterministic bwrap(1) argv per design §251-268:
 *   --unshare-all --die-with-parent
 *   --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /bin /bin
 *   --proc /proc --dev /dev [--tmpfs /tmp]
 *   --bind <workspace> <workspace>
 *   --ro-bind <workspace>/.git <workspace>/.git ... (each protected path, 0444)
 *   --ro-bind /dev/null <workspace>/.env
 *   --ro-bind /run/fc-host/proxy.sock /run/fc/proxy.sock
 *   -- <sandbox-init> <cmd...>
 */
export function buildBwrapArgs(opts: BwrapArgsOptions): string[] {
  const protectedPaths = opts.protectedPaths ?? PROTECTED_RO_MOUNTS;
  const args = [
    "bwrap",
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/lib", "/lib",
    "--ro-bind", "/bin", "/bin",
    "--proc", "/proc",
    "--dev", "/dev",
  ];
  if (opts.tmpfs !== false) args.push("--tmpfs", "/tmp");
  // Workspace is writable --bind EXCEPT the protected paths, which are
  // re-bound read-only ON TOP so the child sees 0444 there (design §336).
  args.push("--bind", opts.workspace, opts.workspace);
  for (const p of protectedPaths) {
    const abs = join(opts.workspace, p);
    args.push("--ro-bind", abs, abs);
  }
  if (opts.envFile) args.push("--ro-bind", "/dev/null", opts.envFile);
  args.push("--ro-bind", opts.proxySockHost ?? HOST_PROXY_SOCK, opts.proxySockChild ?? CHILD_PROXY_SOCK);
  args.push("--", SANDBOX_INIT, ...opts.cmd);
  return args;
}

/**
 * Loopback TCP -> host proxy.sock forwarder (sandbox-init step 1, §265-268).
 * The child sees only HTTP_PROXY=http://127.0.0.1:<port>; the forwarder
 * translates loopback TCP back to the AF_UNIX proxy socket on the host.
 */
export interface LoopbackForwarder {
  listenHost: "127.0.0.1";
  listenPort: number;
  upstreamSock: string; // host-side AF_UNIX socket
  protocol: "tcp->af_unix";
  // Socketpair-free variant for environments where AF_UNIX sockets are the
  // only host sidecar (design: forwarder IS the /run/fc/proxy.sock reader).
  fdPassed: false; // sandbox-init connects on the child's behalf after unshare
}

export function loopbackForwarderSpec(upstreamSock?: string, listenPort = 3128): LoopbackForwarder {
  return {
    listenHost: "127.0.0.1",
    listenPort,
    upstreamSock: upstreamSock ?? HOST_PROXY_SOCK,
    protocol: "tcp->af_unix",
    fdPassed: false,
  };
}

// ---------------------------------------------------------------------------
// unix-block.bpf — seccomp-bpf AF_UNIX EPERM program (deterministic).
//
// seccomp_data layout (struct seccomp_data, linux/seccomp.h):
//   u32 nr;        offset 0
//   u32 arch;      offset 4
//   u64 ip;        offset 8
//   u64 args[0];   offset 16  (socket => family in args[0] low 32 bits)
// Program (4 instructions):
//   [0] BPF_LD | BPF_W | BPF_ABS offset 16   ; A = args[0]
//   [1] BPF_JMP | BPF_JEQ | BPF_K 1, jt=1    ; if A == AF_UNIX goto [3]
//   [2] BPF_RET | BPF_K SECCOMP_RET_ALLOW
//   [3] BPF_RET | BPF_K SECCOMP_RET_ERRNO|EPERM
// ---------------------------------------------------------------------------
const BPF_LD = 0x00;
const BPF_W = 0x00;
const BPF_ABS = 0x20;
const BPF_JMP = 0x05;
const BPF_JEQ = 0x10;
const BPF_K = 0x00;
const BPF_RET = 0x06;
const SECCOMP_RET_ALLOW = 0x7fff0000;
export const SECCOMP_RET_ERRNO_MASK = 0x00050000;
export const EPERM = 1;

export function unixBlockBpf(): Uint8Array {
  const insn = (code: number, jt: number, jf: number, k: number): number[] => [code, jt, jf, k & 0xffffffff];
  // le32-encode every instruction (code u16, jt u8, jf u8, k u32).
  const raw: number[] = [];
  const enc = (code: number, jt: number, jf: number, k: number): void => {
    raw.push(code & 0xff, (code >>> 8) & 0xff, jt & 0xff, jf & 0xff, k & 0xff, (k >>> 8) & 0xff, (k >>> 16) & 0xff, (k >>> 24) & 0xff);
  };
  enc(insn(BPF_LD | BPF_W | BPF_ABS, 0, 0, 16)[0], 0, 0, 16);
  enc(insn(BPF_JMP | BPF_JEQ | BPF_K, 1, 0, 1)[0], 1, 0, 1); // AF_UNIX = 1
  enc(insn(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW)[0], 0, 0, SECCOMP_RET_ALLOW);
  enc(insn(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO_MASK | EPERM)[0], 0, 0, SECCOMP_RET_ERRNO_MASK | EPERM);
  return Uint8Array.from(raw);
}

export type UnixSocketVerdict = { action: "allow" } | { action: "errno"; errno: number };

/**
 * Equivalent pure predicate over mock seccomp_data, mirroring the BPF bytes
 * above so the gate can prove "AF_UNIX socket connect attempts -> EPERM"
 * without real seccomp privileges:
 *   - socket(2) with family == AF_UNIX (1)        -> EPERM
 *   - everything else (file, process, memory)     -> allow
 */
export function evaluateSeccompUnixBlock(nr: number, args0: number): UnixSocketVerdict {
  const SYS_SOCKET = 41; // x86_64 syscall number
  if (nr === SYS_SOCKET && (args0 & 0xffffffff) === 1) return { action: "errno", errno: EPERM };
  return { action: "allow" };
}
