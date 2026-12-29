#!/usr/bin/env python3
"""Terminal lifecycle only. tmux owns the PTY; Foundry owns task acceptance.

One private tmux server per invocation preserves the invoking environment without
copying credentials into command lines or serializing environment variables.
Attach/status never restart a command or infer objective completion from exit 0.
"""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
import uuid

SELF = str(Path(__file__).resolve())
SESSION_NAME = 'future-code'
TERMINAL = {'EXITED', 'FAILED', 'STOPPED', 'UNKNOWN'}
LOG_LIMIT = 4 * 1024 * 1024
# Private servers run with `-f /dev/null`, so tmux's 2000-line default would
# cap how far users can scroll back. 50000 matches a comfortable interactive
# buffer without unbounded memory growth.
SESSION_HISTORY_LIMIT = 50000
# Dead persisted sessions were never reaped: every `--detach`/`--persist`
# leaves a directory with up to 2x4 MiB of logs, and a session whose tmux
# server died reconciles to UNKNOWN but never gets removed. Over days this
# reaches hundreds of directories and >1 GiB, and `--sessions` spawns one
# `tmux has-session` per directory so listing latency grows linearly with the
# stale count. Keep a bounded window of finished sessions instead.
SESSION_RETENTION_SECONDS = 7 * 24 * 3600      # finished sessions kept this long
SESSION_MAX_RETAINED = 200                     # hard cap on finished sessions on disk
SESSION_MIN_RETAINED_SECONDS = 3600            # never let the cap delete very fresh ones
GC_THROTTLE_SECONDS = 6 * 3600                 # auto-prune at most this often
# maybe_gc only runs on session *creation*. A deployment that keeps one
# persistent session alive for days never creates a new session, so dead
# sessions accumulate without bound (observed: .last-gc >26h stale while two
# agents ran for a day). The session worker lives for the whole session
# lifetime, so it is the natural place to keep the sweep alive independently.
WORKER_REAP_INTERVAL_SECONDS = 15 * 60         # worker-driven prune cadence
WORKER_REAP_TICK_SECONDS = 60                  # proc.wait poll granularity
# future-code.sh redirects each ephemeral proxy's stdout/stderr to
# $TMPDIR/future-code-proxy-<port>.log (one per launch). The proxy emits its
# diagnostics through HUANXIN_PROXY_DEBUG_LOG instead, so these redirections
# stay empty and are never removed on exit/crash — accumulating one inode per
# run over days. Reap only empty files past this window.
PROXY_LOG_RETENTION_SECONDS = 24 * 3600


def root():
    path = Path(os.environ.get('FUTURE_CODE_SESSION_DIR',
                               str(Path.home() / '.future-code' / 'terminal'))).absolute()
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError(f'session directory must be owned by this user with mode 700: {path}')
    return path


def session_path(session_id):
    if not re.fullmatch(r'[0-9a-f]{16}', session_id):
        raise ValueError('invalid session ID; use --sessions to list IDs')
    path = root() / session_id
    if not path.is_dir() or path.is_symlink():
        raise ValueError(f'unknown session: {session_id}')
    return path


def write_json(path, data):
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with temporary.open('x', encoding='utf-8') as stream:
            json.dump(data, stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def tmux(path, *args, check=True):
    result = subprocess.run(['tmux', '-L', f'future-code-{os.getuid()}-{path.name}',
                             '-f', '/dev/null', *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10)
    if check and result.returncode:
        raise ValueError(f'tmux: {result.stderr.strip() or "command failed"}')
    return result


def is_dead_server(result):
    """True when a failed `tmux has-session` proves the private server itself is
    gone (dead socket / exited server) rather than a transient miss while a
    freshly created session is still booting. Only these markers let status()
    persist UNKNOWN so dead sessions stop costing a has-session spawn per list."""
    text = (result.stderr or '').strip().lower()
    # "error connecting to" alone also covers permission and resource errors.
    return result.returncode == 1 and (
        text in ('no server running', 'server exited unexpectedly')
        or text.startswith('no server running on ')
        or (text.startswith('error connecting to ') and
            text.endswith(('(no such file or directory)', '(connection refused)')))
    )


def read_status(path):
    """Parse status.json, tolerating a truncated write so one bad session never
    aborts a whole --sessions listing. A malformed/unreadable registry becomes a
    terminal UNKNOWN receipt rather than raising."""
    try:
        data = json.loads((path / 'status.json').read_text())
        if not isinstance(data, dict) or 'state' not in data:
            raise ValueError('status.json missing state')
        return data
    except (OSError, ValueError, TypeError) as error:
        return {'id': path.name, 'state': 'UNKNOWN', 'exitCode': None,
                'error': f'unreadable session status: {error}'}


@contextmanager
def locked_session(path):
    """Serialize status writes and final removal on the stable directory."""
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        yield
    finally:
        os.close(directory)


def commit_status(path, data, *, expected=None):
    """Serialize status transitions without holding a lock across tmux calls.

    The directory is stable across atomic replacements of status.json. A stale
    probe cannot supersede a stop or exit. A confirmed outcome can still
    replace UNKNOWN if the probe won the race.
    """
    with locked_session(path):
        current = read_status(path)
        if current['state'] in {'STOPPED', 'EXITED', 'FAILED'}:
            return current
        if expected is not None and current['state'] != expected:
            return current
        write_json(path / 'status.json', data)
        return data


def status(path):
    data = read_status(path)
    if data['state'] not in TERMINAL:
        was_running = data['state'] == 'RUNNING'
        live = tmux(path, 'has-session', '-t', SESSION_NAME, check=False)
        if live.returncode:
            # The child may have committed its exit receipt while has-session
            # was in flight. Prefer that receipt over a stale RUNNING snapshot.
            data = read_status(path)
            if data['state'] in TERMINAL or (not was_running and data['state'] == 'RUNNING'):
                return data
            # A lost PTY/server cannot tell us whether detached external effects
            # completed. Leave reconciliation to the existing durable runtime.
            persist = data['state'] == 'RUNNING' and is_dead_server(live)
            data = {**data, 'state': 'UNKNOWN', 'exitCode': None,
                    'error': 'terminal server unavailable; inspect saved task state before resuming'}
            # Persist the reconcile *once* when a RUNNING session's server is
            # definitively dead, so later listings/reaps short-circuit instead
            # of re-spawning one `tmux has-session` per dead session forever
            # (linear latency; 144 of 157 observed). Only RUNNING qualifies:
            # STARTING is written before the socket exists, so a concurrent
            # listing could see "No such file or directory" mid-creation — that
            # must never be persisted as dead. We also only persist on stderr
            # markers that prove the server is unreachable, never a transient
            # mid-boot miss, and a racing exit receipt re-read above still wins.
            if persist:
                finished = _finished_at(data, path)
                data = {**data, 'finishedAt': finished or time.time()}
                try:
                    data = commit_status(path, data, expected='RUNNING')
                except OSError:
                    pass
    return data


def session_dirs():
    for path in root().iterdir():
        if re.fullmatch(r'[0-9a-f]{16}', path.name) and not path.is_symlink() and path.is_dir():
            yield path


def socket_dir():
    """Directory tmux uses for `-L` sockets: $TMUX_TMPDIR or $TMPDIR (default
    /tmp), plus `tmux-<uid>`. tmux does NOT unlink a socket on kill-server or on
    server death, so one file accumulates per session lifetime — reclaimed here."""
    base = os.environ.get('TMUX_TMPDIR') or os.environ.get('TMPDIR') or '/tmp'
    return Path(base) / f'tmux-{os.getuid()}'


def reap_sockets(keep=None):
    """Unlink future-code tmux sockets whose server is gone (a dead/orphan
    socket file), leaving any socket named in `keep` (live sessions) alone.
    tmux leaves the socket file behind after kill-server/crash, so over days of
    session churn /tmp/tmux-<uid>/ fills with dead sockets. Returns removed
    socket names."""
    keep = set(keep or ())
    removed = []
    try:
        entries = list(socket_dir().iterdir())
    except OSError:
        return removed
    for entry in entries:
        name = entry.name
        match = re.fullmatch(rf'future-code-{os.getuid()}-([0-9a-f]{{16}})', name)
        if not match or name in keep or entry.is_symlink():
            continue
        if match.group(1) in keep:
            continue
        try:
            before = entry.lstat()
            result = subprocess.run(['tmux', '-L', name, '-f', '/dev/null',
                                     'has-session', '-t', SESSION_NAME],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, timeout=10)
            # Never unlink a replacement socket or trust a transient client error.
            if not is_dead_server(result) or not os.path.samestat(before, entry.lstat()):
                continue
            entry.unlink()
            removed.append(name)
        except (OSError, subprocess.TimeoutExpired):
            pass
    return removed


def reap_proxy_logs(now=None):
    """Unlink empty future-code proxy stdout logs older than the retention
    window. Each launch redirects a fresh proxy's stdout/stderr into
    $TMPDIR/future-code-proxy-<port>.log, but the proxy logs through
    HUANXIN_PROXY_DEBUG_LOG instead, so these stay 0 bytes and are never
    cleaned on exit/crash — one leaked inode per run over days. Only empty files
    are removed so a log that somehow captured output is preserved for
    debugging. Returns removed paths."""
    now = time.time() if now is None else now
    base = os.environ.get('TMUX_TMPDIR') or os.environ.get('TMPDIR') or '/tmp'
    removed = []
    try:
        entries = list(Path(base).glob('future-code-proxy-*.log'))
    except OSError:
        return removed
    for entry in entries:
        try:
            stat = entry.lstat()
            if not entry.is_symlink() and entry.is_file() and stat.st_size == 0 \
                    and now - stat.st_mtime > PROXY_LOG_RETENTION_SECONDS:
                entry.unlink()
                removed.append(str(entry))
        except OSError:
            pass
    return removed


def _finished_at(data, path):
    finished = data.get('finishedAt')
    if isinstance(finished, (int, float)):
        return float(finished)
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def reap_sessions(now=None):
    """Remove dead persisted sessions so disk and listing latency stay bounded.

    Only sessions that are genuinely finished are removed: a STOPPED/EXITED/
    FAILED receipt, or a non-terminal snapshot whose tmux server is gone (which
    `status` reconciles to UNKNOWN). Live RUNNING sessions are never touched.
    Retention is a time window plus a hard cap on the number of finished dirs;
    very fresh finished sessions are always preserved so a burst of short runs
    cannot delete a session the user is still about to inspect. Returns the
    list of removed session IDs."""
    now = time.time() if now is None else now
    finished = []
    for path in session_dirs():
        try:
            data = status(path)  # reconciles dead servers to UNKNOWN
        except (OSError, subprocess.TimeoutExpired):
            continue
        if data['state'] not in TERMINAL:
            continue  # RUNNING (or a still-live server): never reap
        if data['state'] == 'UNKNOWN':
            # A transient miss can be UNKNOWN only in the display snapshot.
            # The persisted RUNNING receipt still owns its logs and registry.
            data = read_status(path)
            if data['state'] not in TERMINAL and data['state'] != 'STARTING':
                continue
        finished.append((_finished_at(data, path), path, data))
    finished.sort()  # oldest first
    removed = []
    excess = len(finished) - SESSION_MAX_RETAINED
    for index, (finished_at, path, data) in enumerate(finished):
        old = now - finished_at > SESSION_RETENTION_SECONDS
        over_cap = index < excess and now - finished_at > SESSION_MIN_RETAINED_SECONDS
        if not (old or over_cap):
            continue
        try:
            # A timed-out launch can still acquire an owner. Probe only when
            # due for deletion, outside the lock, then fence late receipts.
            if data['state'] in ('UNKNOWN', 'STARTING'):
                if not is_dead_server(tmux(path, 'has-session', '-t', SESSION_NAME, check=False)):
                    continue
            with locked_session(path):
                if read_status(path) != data:
                    continue
                shutil.rmtree(path)
                removed.append(path.name)
        except (OSError, subprocess.TimeoutExpired):
            pass
    return removed


def reap_all():
    """Best-effort full sweep: sessions, sockets, proxy logs. Never raises so it
    can run from the session worker without endangering the live session."""
    for reap in (reap_sessions, reap_sockets, reap_proxy_logs):
        try:
            reap()
        except Exception:
            pass


def maybe_gc():
    """Throttled opportunistic reaper invoked on session creation so an
    interactive user never has to run maintenance by hand. Best-effort: any
    failure here must never block launching the session."""
    stamp = root() / '.last-gc'
    try:
        last = stamp.stat().st_mtime
        if time.time() - last < GC_THROTTLE_SECONDS:
            return
    except OSError:
        pass
    try:
        reap_all()
    finally:
        touch_gc_stamp()


def touch_gc_stamp():
    try:
        (root() / '.last-gc').touch()
    except OSError:
        pass


def log_writer(path):
    log = path / 'output.log'
    stream = log.open('ab', buffering=0)
    try:
        while True:
            chunk = os.read(0, 65536)
            if not chunk:
                return
            if stream.tell() + len(chunk) > LOG_LIMIT:
                stream.close()
                log.replace(path / 'output.previous.log')
                stream = log.open('ab', buffering=0)
            stream.write(chunk)
    finally:
        stream.close()


def wait_and_reap(proc, path):
    """Block until the child exits while keeping the reaper alive.

    maybe_gc only fires when a new session is created, so a long-lived session
    (hours to days) leaves dead sessions, sockets and proxy logs accumulating
    unbounded. Reap on a fixed cadence while we wait. A session that outlives
    the throttle refreshes the shared .last-gc stamp so creation-time GC and
    this loop do not double-sweep. Every reap is best-effort and must never
    disturb or terminate the live session. Returns the child's return code."""
    stamp = root() / '.last-gc'
    try:
        next_reap = stamp.stat().st_mtime + WORKER_REAP_INTERVAL_SECONDS
    except OSError:
        next_reap = time.time()
    while True:
        try:
            return proc.wait(timeout=WORKER_REAP_TICK_SECONDS)
        except subprocess.TimeoutExpired:
            pass
        now = time.time()
        if now < next_reap:
            continue
        reap_all()
        touch_gc_stamp()
        next_reap = now + WORKER_REAP_INTERVAL_SECONDS


def worker(path):
    request = path / 'launch.json'
    try:
        argv = json.loads(request.read_text())
        request.unlink()
        # Start logging before the application produces its first output.
        tmux(path, 'set-option', '-s', 'exit-unattached', 'off')
        tmux(path, 'set-option', '-t', SESSION_NAME, 'destroy-unattached', 'off')
        tmux(path, 'pipe-pane', '-o', '-t', SESSION_NAME,
             'exec ' + shlex.join([sys.executable, SELF, '_log', str(path)]))
        # The monitor must survive terminal Ctrl-C while the child handles it.
        signal.signal(signal.SIGINT, lambda *_: None)
        env = {**os.environ, 'FUTURE_CODE_SESSION_CHILD': '1',
               'FUTURE_CODE_TERMINAL_SESSION': path.name}
        proc = subprocess.Popen(argv, env=env)
        signal.signal(signal.SIGTERM, lambda *_: proc.send_signal(signal.SIGTERM))
        data = json.loads((path / 'status.json').read_text())
        # A slow tmux launch can outlive the launching client's timeout.
        # The worker now has a real child, resolving that UNKNOWN receipt.
        data.pop('error', None)
        data.pop('finishedAt', None)
        commit_status(path, {**data, 'state': 'RUNNING'})
        code = wait_and_reap(proc, path)
        code = code if code >= 0 else 128 - code
        commit_status(path, {**data, 'state': 'EXITED',
                             'exitCode': code, 'finishedAt': time.time()})
        return code
    except Exception as error:
        data = json.loads((path / 'status.json').read_text())
        commit_status(path, {**data, 'state': 'FAILED',
                             'error': str(error), 'exitCode': 1, 'finishedAt': time.time()})
        print(f'future-code: session failed: {error}', file=sys.stderr)
        return 1
    finally:
        request.unlink(missing_ok=True)


def attach(path):
    data = status(path)
    if data['state'] in TERMINAL:
        print(json.dumps(data, indent=2))
        return data.get('exitCode') if data.get('exitCode') is not None else 1
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise ValueError('--attach requires an interactive terminal; use --session-log for output')
    # Only this client belongs to the SSH/browser terminal. Losing it leaves the
    # server, application and provider proxy alive in their independent session.
    result = subprocess.run(['tmux', '-L', f'future-code-{os.getuid()}-{path.name}',
                             'attach-session', '-t', SESSION_NAME])
    data = status(path)
    return data['exitCode'] if data.get('exitCode') is not None else result.returncode


def main(args):
    os.umask(0o077)
    if args and args[0] in ('_worker', '_log'):
        return worker(Path(args[1])) if args[0] == '_worker' else log_writer(Path(args[1]))
    if not shutil.which('tmux'):
        raise ValueError('persistent sessions require tmux; install tmux or use --foreground explicitly')
    launcher, args = args[0], args[1:]
    if not args:
        raise ValueError('missing session command')
    command, rest = args[0], args[1:]
    if command == '--gc':
        if rest:
            raise ValueError('--gc takes no arguments')
        for session_id in reap_sessions():
            print(session_id)
        for socket_name in reap_sockets():
            print(socket_name)
        for log_path in reap_proxy_logs():
            print(log_path)
        return 0
    if command == '--sessions':
        if rest:
            raise ValueError('--sessions takes no arguments')
        for path in sorted(root().iterdir()):
            if re.fullmatch(r'[0-9a-f]{16}', path.name) and not path.is_symlink() and (path / 'status.json').exists():
                print(json.dumps(status(path)))
        return 0
    if command in ('--attach', '--session-status', '--session-log', '--stop-session'):
        if len(rest) != 1:
            raise ValueError(f'{command} requires exactly one session ID')
        path = session_path(rest[0])
        if command == '--attach':
            return attach(path)
        if command == '--session-status':
            print(json.dumps(status(path), indent=2))
        elif command == '--session-log':
            for name in ('output.previous.log', 'output.log'):
                if (path / name).exists():
                    sys.stdout.buffer.write((path / name).read_bytes())
        else:
            data = status(path)
            if data['state'] in TERMINAL:
                raise ValueError(f'session is already {data["state"]}; no process was signalled')
            tmux(path, 'kill-session', '-t', SESSION_NAME)
            commit_status(path, {**data, 'state': 'STOPPED',
                                 'exitCode': None, 'finishedAt': time.time()})
        return 0
    if command not in ('--persist', '--detach'):
        raise ValueError(f'unknown session command: {command}')
    if command == '--persist' and not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise ValueError('--persist requires a terminal; use --detach for headless work')
    # Explicit `-- COMMAND ...` also protects a Foundry/Swarm supervisor or any
    # other command without interpreting its arguments through another shell.
    argv = rest[1:] if rest[:1] == ['--'] else ['bash', launcher, *rest]
    if not argv:
        raise ValueError('missing command after --')
    # Opportunistically prune dead sessions so disk and listing cost stay bounded
    # without requiring manual maintenance. Throttled and best-effort.
    try:
        maybe_gc()
    except Exception:
        pass
    path = root() / uuid.uuid4().hex[:16]
    path.mkdir(mode=0o700)
    write_json(path / 'status.json', {'id': path.name, 'state': 'STARTING',
               'cwd': os.getcwd(), 'createdAt': time.time(), 'exitCode': None})
    write_json(path / 'launch.json', argv)
    size = shutil.get_terminal_size((120, 40))
    try:
        # Configure the private server BEFORE the first window exists:
        # history-limit only applies to new windows, and mouse must be on for
        # the wheel to enter copy-mode over the pane's scrollback. With
        # `-f /dev/null` the user's tmux.conf never runs, so these defaults
        # (mouse off, 2000-line history) would otherwise make scrolling up to
        # see earlier output impossible — matching the reported bug.
        tmux(path, 'start-server', ';',
             'set-option', '-g', 'history-limit', str(SESSION_HISTORY_LIMIT), ';',
             'set-option', '-g', 'mouse', 'on', ';',
             'new-session', '-d', '-s', SESSION_NAME, '-c', os.getcwd(),
             '-x', str(size.columns), '-y', str(size.lines), '--',
             sys.executable, SELF, '_worker', str(path))
    except Exception as error:
        uncertain = isinstance(error, subprocess.TimeoutExpired)
        if not uncertain:
            (path / 'launch.json').unlink(missing_ok=True)
        data = json.loads((path / 'status.json').read_text())
        if data['state'] == 'STARTING':
            commit_status(path, {**data, 'state': 'UNKNOWN' if uncertain else 'FAILED',
                                 'error': str(error), 'exitCode': None}, expected='STARTING')
        raise
    print(f'future-code: persistent session {path.name}; reconnect with future-code --attach {path.name}',
          file=sys.stderr, flush=True)
    if command == '--detach':
        print(path.name)
        return 0
    return attach(path)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'future-code: {error}', file=sys.stderr)
        sys.exit(2)
