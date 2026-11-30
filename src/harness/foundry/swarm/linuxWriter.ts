// Inline host launcher so standalone builds pin the same policy as source builds.
// The parent has already attached this process to its cgroup before it runs.
export const linuxWriterGuard = String.raw`
import ctypes as C
import errno
import os
import sys


class PathRule(C.Structure):
    _pack_ = 1
    _fields_ = [("access", C.c_uint64), ("root_fd", C.c_int32)]


def restrict(group, home, scratch):
    if os.uname().machine not in ("x86_64", "aarch64"):
        raise ValueError("unsupported Landlock architecture")
    libc = C.CDLL(None, use_errno=True)
    libc.syscall.restype = C.c_long

    def sys_call(number, *args):
        result = libc.syscall(number, *args)
        if result < 0:
            error = C.get_errno()
            raise OSError(error, os.strerror(error))
        return result

    # Landlock ABI 3 covers both writable opens and truncation.
    if sys_call(444, None, 0, 1) < 3:
        raise ValueError("Landlock ABI 3 required")
    write_file = (1 << 1) | (1 << 14)
    write_tree = write_file | sum(1 << bit for bit in range(4, 14))
    mask = C.c_uint64(write_tree)
    ruleset = sys_call(444, C.byref(mask), C.sizeof(mask), 0)
    try:
        scope = [os.getcwd(), home]
        if scratch:
            scope.append(scratch)
        for path in scope + ["/dev/null"]:
            path = os.path.realpath(path)
            if os.path.commonpath([path, group]) == path:
                raise ValueError("write scope contains cgroup controls")
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = PathRule(write_file if path == "/dev/null" else write_tree, fd)
                sys_call(445, ruleset, 1, C.byref(rule), 0)
            finally:
                os.close(fd)
        if libc.prctl(38, 1, 0, 0, 0) != 0:
            raise OSError(C.get_errno(), "PR_SET_NO_NEW_PRIVS")
        sys_call(446, ruleset, 0)
    finally:
        os.close(ruleset)
    # The capability probe and every live writer prove the control files
    # remain unavailable from inside the installed policy.
    for path in (os.path.join(group, "cgroup.procs"), os.path.join(group, "cgroup.kill"),
                 os.path.join(os.path.dirname(group), "cgroup.procs")):
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CLOEXEC)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EPERM, errno.EROFS):
                raise
        else:
            os.close(fd)
            raise ValueError("cgroup control is writable")


try:
    group, home, scratch, *command = sys.argv[1:]
    restrict(os.path.realpath(group), home, scratch)
    os.execvpe(command[0], command, os.environ)
except (OSError, ValueError) as error:
    print("CLOSURE_WRITER_POLICY_UNPROVEN: " + str(error), file=sys.stderr)
    sys.exit(126)
`;
