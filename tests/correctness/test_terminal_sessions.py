"""Real tmux/PTY integration tests. No LLM credentials or network required."""
import importlib.util
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import termios
import time
import unittest
from contextlib import ExitStack
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
LAUNCHER = ROOT / 'future-code.sh'
SESSIONS = ROOT / 'src' / 'terminal' / 'sessions.py'


def terminal_unavailable():
    if os.name != 'posix' or not shutil.which('tmux'):
        return 'requires tmux on POSIX'
    try:
        with socket.socket(socket.AF_UNIX):
            return ''
    except OSError as error:
        return f'runner blocks Unix sockets required by tmux: {error}'


UNAVAILABLE = terminal_unavailable()
if UNAVAILABLE and os.environ.get('FUTURE_CODE_REQUIRE_TERMINAL_TESTS') == '1':
    raise RuntimeError(UNAVAILABLE)


@unittest.skipIf(UNAVAILABLE, UNAVAILABLE)
class TerminalSessions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='future-terminal-')
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.env = {**os.environ, 'FUTURE_CODE_SESSION_DIR': str(self.path / 'sessions'),
                    'TERM': 'xterm-256color'}
        self.env.pop('TMUX', None)
        self.env.pop('STY', None)
        self.env.pop('FUTURE_CODE_SESSION_CHILD', None)
        self.env.pop('FUTURE_CODE_PERSIST', None)
        self.env.pop('FUTURE_CODE_CONFIG_FILE', None)
        self.env.pop('FUTURE_CODE_BIN', None)
        self.addCleanup(self.stop_all)

    def call(self, *args, check=True):
        result = subprocess.run(['bash', str(LAUNCHER), *args], env=self.env,
                                text=True, capture_output=True, timeout=15)
        if check:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def stop_all(self):
        for path in (self.path / 'sessions').glob('*'):
            subprocess.run(['tmux', '-L', f'future-code-{os.getuid()}-{path.name}', 'kill-server'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)

    def wait_for(self, predicate, message='condition not reached'):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.03)
        self.fail(message)

    def status(self, session_id):
        return json.loads(self.call('--session-status', session_id).stdout)

    def test_detached_exit_receipt_argv_and_environment_are_preserved_without_replay(self):
        record = self.path / 'record.json'
        self.env['TERMINAL_FIXTURE_SECRET'] = 'private-runtime-token'
        special = 'spaces; $(touch NEVER_CREATE_THIS) `echo no` \' " 日本語'
        code = ("import json,os,sys\nfrom pathlib import Path\n"
                f"p=Path({str(record)!r})\n"
                "p.write_text(json.dumps([sys.argv[1:],os.environ['TERMINAL_FIXTURE_SECRET']]))\n"
                "print('offline output', flush=True)\nsys.exit(37)\n")
        result = self.call('--detach', '--', sys.executable, '-c', code, special)
        session_id = result.stdout.strip()
        self.assertRegex(session_id, r'^[0-9a-f]{16}$')
        final = self.wait_for(lambda: (state if (state := self.status(session_id))['state'] == 'EXITED' else None))
        self.assertEqual(final['exitCode'], 37)
        self.assertEqual(json.loads(record.read_text()), [[special], 'private-runtime-token'])
        self.wait_for(lambda: 'offline output' in self.call('--session-log', session_id).stdout)
        self.assertFalse((self.path / 'sessions' / session_id / 'launch.json').exists())
        self.assertNotIn('private-runtime-token', json.dumps(final))
        self.assertFalse((ROOT / 'NEVER_CREATE_THIS').exists())
        self.assertEqual(self.call('--attach', session_id, check=False).returncode, 37)
        self.assertEqual(json.loads(record.read_text()), [[special], 'private-runtime-token'])
        self.assertIn(session_id, self.call('--sessions').stdout)

    def pty_start(self, *args):
        master, slave = pty.openpty()
        def own_terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)
        proc = subprocess.Popen(['bash', str(LAUNCHER), *args], env=self.env,
                                stdin=slave, stdout=slave, stderr=slave, preexec_fn=own_terminal)
        os.close(slave)
        self.addCleanup(self.close_client, proc, master)
        return proc, master

    @staticmethod
    def close_client(proc, master):
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=5)
        try:
            os.close(master)
        except OSError:
            pass

    def read_until(self, master, pattern):
        output = b''
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if select.select([master], [], [], .1)[0]:
                try:
                    output += os.read(master, 65536)
                except OSError:
                    break
                match = re.search(pattern, output)
                if match:
                    return match
        self.fail(f'PTY output missing {pattern!r}: {output[-3000:]!r}')

    def test_browser_terminal_disconnect_survives_and_reattaches_same_process(self):
        record = self.path / 'pid'
        config = self.path / 'model.env'
        # Use the real OpenAI proxy and a fixture binary. No upstream API call.
        config.write_text('FUTURE_CODE_API_KEY=offline\nFUTURE_CODE_MODEL=offline\n'
                          'FUTURE_CODE_BASE_URL=http://127.0.0.1:1\n')
        binary = self.path / 'fixture-binary'
        binary.write_text(f'#!{sys.executable}\nimport os,time\nfrom pathlib import Path\n'
                          f'Path({str(record)!r}).write_text(str(os.getpid()))\n'
                          "print('READY-FOR-DISCONNECT',flush=True)\n"
                          'while True: time.sleep(.05)\n')
        binary.chmod(0o700)
        self.env.update(FUTURE_CODE_CONFIG_FILE=str(config), FUTURE_CODE_BIN=str(binary),
                        TMPDIR=str(self.path))
        proc, master = self.pty_start()  # Automatic protection, no SSH_* needed.
        self.read_until(master, b'READY-FOR-DISCONNECT')
        # The registry also contains .last-gc. Directory enumeration order
        # varies by filesystem, and a duplicate session should fail this test.
        sessions = [p.name for p in (self.path / 'sessions').iterdir() if p.is_dir()]
        self.assertEqual(len(sessions), 1, sessions)
        session_id = sessions[0]
        self.assertRegex(session_id, r'^[0-9a-f]{16}$')
        pid = int(record.read_text())
        proc.send_signal(signal.SIGHUP)  # Simulate losing the browser/SSH client.
        proc.wait(timeout=5)
        os.close(master)
        time.sleep(.15)
        os.kill(pid, 0)
        self.assertEqual(self.status(session_id)['state'], 'RUNNING')
        log = self.call('--session-log', session_id).stdout
        endpoint = re.search(r'proxy ready on (http://127\.0\.0\.1:\d+)', log)
        self.assertIsNotNone(endpoint, log)
        import urllib.request
        with urllib.request.urlopen(endpoint.group(1) + '/health', timeout=2) as response:
            self.assertEqual(response.status, 200)
        other, other_master = self.pty_start('--attach', session_id)
        self.read_until(other_master, b'READY-FOR-DISCONNECT')
        self.assertEqual(int(record.read_text()), pid, 'attach must not execute a second invocation')
        self.call('--stop-session', session_id)
        other.wait(timeout=5)
        self.assertEqual(self.status(session_id)['state'], 'STOPPED')
        self.wait_for(lambda: not Path(f'/proc/{pid}').exists(), 'application survived explicit stop')
        import urllib.error
        def proxy_stopped():
            try:
                urllib.request.urlopen(endpoint.group(1) + '/health', timeout=.2).close()
                return False
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                return True
        self.wait_for(proxy_stopped, 'proxy survived explicit stop')

    def test_session_subcommands_dispatch_even_inside_a_persistent_session(self):
        # A process running inside a session exports FUTURE_CODE_SESSION_CHILD=1.
        # Explicit --sessions/--detach/... must still reach the session driver
        # (previously they fell through to the binary: "unknown option '--detach'").
        inside = {**self.env, 'FUTURE_CODE_SESSION_CHILD': '1', 'TMUX': '/tmp/fake,1,0'}
        listed = subprocess.run(['bash', str(LAUNCHER), '--sessions'], env=inside,
                                text=True, capture_output=True, timeout=15)
        self.assertEqual(listed.returncode, 0, listed.stderr)
        self.assertNotIn('unknown option', listed.stderr)
        detached = subprocess.run(['bash', str(LAUNCHER), '--detach', '--', sys.executable, '-c', 'pass'],
                                  env=inside, text=True, capture_output=True, timeout=15)
        self.assertEqual(detached.returncode, 0, detached.stderr)
        self.assertRegex(detached.stdout.strip(), r'^[0-9a-f]{16}$')

    def test_corrupt_status_json_does_not_abort_listing_or_status(self):
        base = self.path / 'sessions'
        base.mkdir(mode=0o700)
        bad = base / ('0' * 16)
        bad.mkdir(mode=0o700)
        (bad / 'status.json').write_text('{not json')
        (bad / 'status.json').chmod(0o600)
        listed = self.call('--sessions')
        self.assertIn('0' * 16, listed.stdout)
        self.assertEqual(self.status('0' * 16)['state'], 'UNKNOWN')

    def test_lost_server_is_unknown_and_status_never_restarts_command(self):
        result = self.call('--detach', '--', sys.executable, '-c', 'import time; time.sleep(60)')
        session_id = result.stdout.strip()
        self.wait_for(lambda: self.status(session_id)['state'] == 'RUNNING')
        subprocess.run(['tmux', '-L', f'future-code-{os.getuid()}-{session_id}', 'kill-server'], check=True)
        state = self.status(session_id)
        self.assertEqual(state['state'], 'UNKNOWN')
        self.assertIsNone(state['exitCode'])
        self.assertEqual(self.call('--attach', session_id, check=False).returncode, 1)

    def test_invalid_ids_are_rejected_and_registry_files_are_private(self):
        result = self.call('--session-status', '../../outside', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('invalid session ID', result.stderr)
        session_id = self.call('--detach', '--', sys.executable, '-c', 'pass').stdout.strip()
        self.wait_for(lambda: self.status(session_id)['state'] == 'EXITED')
        for path in [self.path / 'sessions', self.path / 'sessions' / session_id,
                     self.path / 'sessions' / session_id / 'status.json']:
            self.assertEqual(path.stat().st_mode & 0o077, 0, str(path))

    def test_missing_command_and_unsafe_registry_fail_without_execution(self):
        self.assertIn('missing command', self.call('--detach', '--', check=False).stderr)
        base = self.path / 'sessions'
        base.mkdir(mode=0o755)
        base.chmod(0o755)  # mkdir mode is masked by the process umask
        self.assertIn('mode 700', self.call('--detach', '--', sys.executable, '-c', 'pass', check=False).stderr)


class SessionStatusRace(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('terminal_sessions', SESSIONS)
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.running = {'id': self.path.name, 'state': 'RUNNING', 'exitCode': None}

    def test_worker_can_confirm_a_launch_after_the_tmux_client_timed_out(self):
        module = self.module
        module.write_json(self.path / 'status.json', {
            **self.running, 'state': 'UNKNOWN', 'error': 'launch timed out',
        })
        module.write_json(self.path / 'launch.json', ['fixture'])
        module.tmux = lambda *a, **kw: None

        def child_wait(proc, path):
            self.assertEqual(module.read_status(path), self.running)
            return 37

        module.wait_and_reap = child_wait
        with patch.object(module.signal, 'signal'), patch.object(module.subprocess, 'Popen'):
            self.assertEqual(module.worker(self.path), 37)
        result = module.read_status(self.path)
        self.assertEqual((result['state'], result['exitCode']), ('EXITED', 37))
        self.assertNotIn('error', result)

    def test_probe_started_during_boot_must_not_retire_a_newly_running_session(self):
        module = self.module
        module.write_json(self.path / 'status.json', {**self.running, 'state': 'STARTING'})

        def finish_launch(*args, **kwargs):
            module.commit_status(self.path, self.running, expected='STARTING')
            return subprocess.CompletedProcess([], 1, stderr='no server running')

        module.tmux = finish_launch
        self.assertEqual(module.status(self.path), self.running)
        self.assertEqual(module.read_status(self.path), self.running)

    def test_confirmed_stop_replaces_unknown_and_survives_late_worker_updates(self):
        module = self.module
        module.write_json(self.path / 'status.json', self.running)
        module.tmux = lambda *a, **kw: subprocess.CompletedProcess([], 1, stderr='no server running')
        self.assertEqual(module.status(self.path)['state'], 'UNKNOWN')
        stopped = {**self.running, 'state': 'STOPPED', 'finishedAt': 100}
        self.assertEqual(module.commit_status(self.path, stopped), stopped)
        for state in ('RUNNING', 'EXITED', 'FAILED'):
            self.assertEqual(module.commit_status(self.path, {**self.running, 'state': state}), stopped)
            self.assertEqual(module.read_status(self.path), stopped)

    def test_late_dead_server_probe_cannot_replace_a_terminal_receipt(self):
        module = self.module
        module.tmux = lambda *a, **kw: subprocess.CompletedProcess([], 1, stderr='no server running')
        for state, code in [('STOPPED', None), ('EXITED', 37), ('FAILED', 1)]:
            with self.subTest(state=state):
                module.write_json(self.path / 'status.json', self.running)
                terminal = {**self.running, 'state': state, 'exitCode': code, 'finishedAt': 100}

                def finish_during_probe(data, path):
                    # Deterministic interleaving after status() re-read RUNNING
                    # and before the stale UNKNOWN would replace status.json.
                    module.write_json(path / 'status.json', terminal)
                    return 99

                module._finished_at = finish_during_probe
                self.assertEqual(module.status(self.path), terminal)
                self.assertEqual(module.read_status(self.path), terminal)

    def test_gc_keeps_old_session_and_socket_on_inconclusive_probes(self):
        module = self.module
        session_id = 'a' * 16
        path = self.path / session_id
        running = {**self.running, 'id': session_id}
        log = path / 'output.log'
        name = f'future-code-{os.getuid()}-{session_id}'
        with patch.dict(os.environ, FUTURE_CODE_SESSION_DIR=str(self.path),
                        TMUX_TMPDIR=str(self.path)):
            module.socket_dir().mkdir()
            sock = module.socket_dir() / name
            now = time.time() + module.SESSION_RETENTION_SECONDS + 3600
            for error in ("can't find session: future-code", 'protocol version mismatch',
                          'error connecting to /tmp/socket (Permission denied)'):
                with self.subTest(error=error), patch.object(
                        module.subprocess, 'run', return_value=subprocess.CompletedProcess(
                            [], 1, stderr=error)):
                    path.mkdir(exist_ok=True)
                    sock.touch()
                    log.write_text('still working')
                    module.write_json(path / 'status.json', running)
                    self.assertEqual(module.reap_sessions(now), [])
                    self.assertEqual(module.read_status(path), running)
                    self.assertEqual(log.read_text(), 'still working')
                    self.assertEqual(module.reap_sockets(), [])
                    self.assertTrue(sock.exists())
            with patch.object(module.subprocess, 'run',
                              side_effect=subprocess.TimeoutExpired(['tmux'], timeout=10)):
                self.assertEqual(module.reap_sessions(now), [])
                self.assertEqual(module.read_status(path), running)
                self.assertEqual(module.reap_sockets(), [])
                self.assertTrue(sock.exists())

    def test_gc_rechecks_uncertain_receipts_and_preserves_late_launch(self):
        module = self.module
        path = self.path / ('b' * 16)
        path.mkdir()
        unknown = {'id': path.name, 'state': 'UNKNOWN', 'exitCode': None, 'finishedAt': 1}
        module.write_json(path / 'status.json', unknown)
        with patch.dict(os.environ, FUTURE_CODE_SESSION_DIR=str(self.path)):
            module.tmux = lambda *a, **kw: subprocess.CompletedProcess([], 0)
            self.assertEqual(module.reap_sessions(), [])
            self.assertEqual(module.read_status(path), unknown)

            def late_worker(*args, **kwargs):
                module.commit_status(path, {**self.running, 'id': path.name})
                return subprocess.CompletedProcess([], 1, stderr='no server running')

            module.tmux = late_worker
            self.assertEqual(module.reap_sessions(), [])
            self.assertEqual(module.read_status(path)['state'], 'RUNNING')

    def test_gc_removes_confirmed_dead_session_and_only_the_probed_socket(self):
        module = self.module
        path = self.path / ('c' * 16)
        path.mkdir()
        module.write_json(path / 'status.json', {**self.running, 'id': path.name})
        dead = subprocess.CompletedProcess(
            [], 1, stderr='error connecting to /tmp/socket (No such file or directory)')
        self.assertTrue(module.is_dead_server(
            subprocess.CompletedProcess([], 1, stderr='no server running on /tmp/socket')))
        with patch.dict(os.environ, FUTURE_CODE_SESSION_DIR=str(self.path),
                        TMUX_TMPDIR=str(self.path)):
            module.tmux = lambda *a, **kw: dead
            self.assertEqual(module.reap_sessions(time.time() + module.SESSION_RETENTION_SECONDS + 3600),
                             [path.name])
            module.socket_dir().mkdir()
            sock = module.socket_dir() / f'future-code-{os.getuid()}-{path.name}'
            sock.touch()

            def replace_socket(*args, **kwargs):
                sock.rename(self.path / 'old-socket')
                sock.touch()
                return dead

            with patch.object(module.subprocess, 'run', side_effect=replace_socket):
                self.assertEqual(module.reap_sockets(), [])
                self.assertTrue(sock.exists())
            with patch.object(module.subprocess, 'run', return_value=dead):
                self.assertEqual(module.reap_sockets(), [sock.name])
                self.assertFalse(sock.exists())


class TerminalLogBounds(unittest.TestCase):
    def test_log_rotation_bounds_disk_without_dropping_latest_output(self):
        spec = importlib.util.spec_from_file_location('terminal_sessions', SESSIONS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            source = path / 'input'
            source.write_bytes(b'a' * (module.LOG_LIMIT * 3) + b'LATEST-OUTPUT')
            with source.open('rb') as stream:
                subprocess.run([sys.executable, str(SESSIONS), '_log', str(path)],
                               stdin=stream, check=True, timeout=10)
            self.assertLessEqual((path / 'output.log').stat().st_size, module.LOG_LIMIT)
            self.assertLessEqual((path / 'output.previous.log').stat().st_size, module.LOG_LIMIT)
            self.assertTrue((path / 'output.log').read_bytes().endswith(b'LATEST-OUTPUT'))


@unittest.skipIf(UNAVAILABLE, UNAVAILABLE)
class SessionReaper(unittest.TestCase):
    """Dead persisted sessions must be reaped so disk and listing latency stay
    bounded; live sessions must never be touched."""

    def load(self):
        spec = importlib.util.spec_from_file_location('terminal_sessions', SESSIONS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def fake_session(self, base, name, state, finished, now):
        path = base / name
        path.mkdir(mode=0o700)
        data = {'id': name, 'state': state, 'createdAt': finished - 100, 'exitCode': 0}
        if finished is not None:
            data['finishedAt'] = finished
        (path / 'status.json').write_text(json.dumps(data))
        (path / 'output.log').write_text('x' * 1000)
        return path

    def test_reap_removes_old_and_dead_but_keeps_fresh_and_running(self):
        module = self.load()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            base.chmod(0o700)
            os.environ['FUTURE_CODE_SESSION_DIR'] = str(base)
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            module.SESSION_RETENTION_SECONDS = 3600
            module.SESSION_MAX_RETAINED = 200
            module.SESSION_MIN_RETAINED_SECONDS = 0
            now = time.time()
            old = self.fake_session(base, 'a' * 16, 'EXITED', now - 7200, now)
            failed = self.fake_session(base, 'c' * 16, 'FAILED', now - 9000, now)
            fresh = self.fake_session(base, 'b' * 16, 'STOPPED', now - 10, now)
            # A RUNNING snapshot whose server is gone reconciles to UNKNOWN and
            # is therefore finished: it must be reaped when old.
            dead = self.fake_session(base, 'd' * 16, 'RUNNING', now - 10000, now)
            removed = set(module.reap_sessions(now=now))
            self.assertEqual(removed, {'a' * 16, 'c' * 16, 'd' * 16})
            self.assertFalse(old.exists())
            self.assertFalse(failed.exists())
            self.assertFalse(dead.exists())
            self.assertTrue(fresh.exists(), 'a fresh finished session must survive')

    def test_hard_cap_bounds_finished_dirs_and_never_deletes_live(self):
        module = self.load()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            base.chmod(0o700)
            os.environ['FUTURE_CODE_SESSION_DIR'] = str(base)
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            module.SESSION_RETENTION_SECONDS = 10 ** 9  # disable time-based reaping
            module.SESSION_MAX_RETAINED = 3
            module.SESSION_MIN_RETAINED_SECONDS = 0
            now = time.time()
            ids = [f'{i:016x}' for i in range(1, 11)]
            for offset, session_id in enumerate(ids):
                self.fake_session(base, session_id, 'EXITED', now - 100000 + offset, now)
            module.reap_sessions(now=now)
            remaining = sorted(p.name for p in module.session_dirs())
            self.assertEqual(len(remaining), 3, remaining)
            # The three most-recently finished survive; the rest are gone.
            self.assertEqual(remaining, ids[-3:])

    def test_dead_running_session_persists_unknown_once_and_live_is_untouched(self):
        # A crash leaves status.json at RUNNING with no server. status() used to
        # reconcile to UNKNOWN only in memory, so every later listing re-spawned
        # one `tmux has-session` per dead session forever (linear `--sessions`
        # latency; 144 of 157 sessions observed). Once the server is provably
        # gone, the UNKNOWN receipt must be persisted exactly once.
        module = self.load()
        if not shutil.which('tmux'):
            self.skipTest('requires tmux')
        with tempfile.TemporaryDirectory() as directory, ExitStack() as servers:
            os.environ['FUTURE_CODE_SESSION_DIR'] = directory
            os.environ['TMUX_TMPDIR'] = directory
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            self.addCleanup(os.environ.pop, 'TMUX_TMPDIR', None)
            base = Path(directory)
            base.chmod(0o700)
            # No server ever created for this ID: has-session proves it is dead.
            # A real crashed RUNNING receipt carries no finishedAt.
            dead = base / ('e' * 16)
            dead.mkdir(mode=0o700)
            (dead / 'status.json').write_text(json.dumps(
                {'id': 'e' * 16, 'state': 'RUNNING', 'createdAt': time.time() - 100, 'exitCode': 0}))
            reconciled = module.status(dead)
            self.assertEqual(reconciled['state'], 'UNKNOWN')
            self.assertIsNone(reconciled['exitCode'])
            self.assertIn('finishedAt', reconciled)
            # The reconcile is durable: the next read short-circuits without a
            # has-session probe (a non-terminal MARKER alone would re-probe).
            persisted = json.loads((dead / 'status.json').read_text())
            self.assertEqual(persisted['state'], 'UNKNOWN')
            # A real live server must never be rewritten to UNKNOWN.
            live_id = 'f' * 16
            live = base / live_id
            live.mkdir(mode=0o700)
            (live / 'status.json').write_text(json.dumps(
                {'id': live_id, 'state': 'RUNNING', 'createdAt': time.time() - 100, 'exitCode': 0}))
            socket_name = f'future-code-{os.getuid()}-{live_id}'
            subprocess.run(['tmux', '-L', socket_name, '-f', '/dev/null', 'new-session',
                            '-d', '-s', 'future-code', 'sleep', '30'], check=True)
            # Stop the private server before its socket directory is removed.
            servers.callback(subprocess.run, ['tmux', '-L', socket_name, '-f', '/dev/null', 'kill-server'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.assertEqual(module.status(live)['state'], 'RUNNING')
            self.assertEqual(json.loads((live / 'status.json').read_text())['state'], 'RUNNING')

    def test_starting_session_is_never_persisted_unknown(self):
        # main() writes STARTING before it creates the tmux server and socket.
        # A concurrent --sessions in that window sees has-session fail with
        # "No such file or directory"; persisting that would mark a session
        # that is still booting as dead and delete it once retention passes.
        # Only a RUNNING snapshot may be persisted UNKNOWN.
        module = self.load()
        if not shutil.which('tmux'):
            self.skipTest('requires tmux')
        with tempfile.TemporaryDirectory() as directory:
            os.environ['FUTURE_CODE_SESSION_DIR'] = directory
            os.environ['TMUX_TMPDIR'] = directory
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            self.addCleanup(os.environ.pop, 'TMUX_TMPDIR', None)
            base = Path(directory)
            base.chmod(0o700)
            starting = base / ('a' * 16)
            starting.mkdir(mode=0o700)
            (starting / 'status.json').write_text(json.dumps(
                {'id': 'a' * 16, 'state': 'STARTING', 'createdAt': time.time(), 'exitCode': None}))
            # No server/socket exists yet: has-session fails with a dead marker.
            self.assertEqual(module.status(starting)['state'], 'UNKNOWN')
            persisted = json.loads((starting / 'status.json').read_text())
            self.assertEqual(persisted['state'], 'STARTING',
                             'a booting session must never be durably marked dead')
            self.assertNotIn('finishedAt', persisted)

    def test_is_dead_server_ignores_transient_boot_miss(self):
        # A listing racing a freshly created session may see "can't find
        # session"/"no such session" while the server is still coming up; those
        # must NOT persist UNKNOWN or we would mark a healthy session dead.
        module = self.load()
        booting = subprocess.CompletedProcess([], 1, stdout='',
                                              stderr="can't find session: future-code")
        missing = subprocess.CompletedProcess([], 1, stdout='', stderr='no such session: future-code')
        dead = subprocess.CompletedProcess([], 1, stdout='', stderr='server exited unexpectedly')
        self.assertFalse(module.is_dead_server(booting))
        self.assertFalse(module.is_dead_server(missing))
        self.assertTrue(module.is_dead_server(dead))

    def test_gc_subcommand_is_dispatched(self):
        if UNAVAILABLE:
            self.skipTest(UNAVAILABLE)
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / 'sessions'
            env = {**os.environ, 'FUTURE_CODE_SESSION_DIR': str(base), 'TERM': 'xterm-256color'}
            env.pop('TMUX', None)
            result = subprocess.run(['bash', str(LAUNCHER), '--gc'], env=env,
                                    text=True, capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_reap_sockets_unlinks_dead_but_keeps_live_server(self):
        # tmux never unlinks a socket on kill-server/crash, so dead socket files
        # accumulate in $TMUX_TMPDIR/tmux-<uid>/ across session churn.
        module = self.load()
        if not shutil.which('tmux'):
            self.skipTest('requires tmux')
        with tempfile.TemporaryDirectory() as directory, ExitStack() as servers:
            os.environ['TMUX_TMPDIR'] = directory
            self.addCleanup(os.environ.pop, 'TMUX_TMPDIR', None)
            sock_dir = Path(directory) / f'tmux-{os.getuid()}'
            sock_dir.mkdir(mode=0o700)
            uid = os.getuid()
            live = f'future-code-{uid}-{"a" * 16}'
            dead = f'future-code-{uid}-{"b" * 16}'
            subprocess.run(['tmux', '-L', live, '-f', '/dev/null', 'new-session',
                            '-d', '-s', 'future-code', 'sleep', '30'], check=True)
            servers.callback(subprocess.run, ['tmux', '-L', live, '-f', '/dev/null', 'kill-server'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(['tmux', '-L', dead, '-f', '/dev/null', 'new-session',
                            '-d', '-s', 'future-code', 'sleep', '30'], check=True)
            subprocess.run(['tmux', '-L', dead, '-f', '/dev/null', 'kill-server'], check=True)
            self.assertTrue((sock_dir / dead).exists(), 'kill-server should leave a socket file')
            removed = module.reap_sockets()
            self.assertIn(dead, removed)
            self.assertNotIn(live, removed)
            self.assertFalse((sock_dir / dead).exists())
            self.assertTrue((sock_dir / live).exists(), 'a live server socket must remain')

    def test_reap_proxy_logs_unlinks_only_old_empty_files(self):
        # future-code.sh redirects each ephemeral proxy's stdout/stderr to
        # $TMPDIR/future-code-proxy-<port>.log; the proxy logs via
        # HUANXIN_PROXY_DEBUG_LOG, so these stay empty and leak one inode per
        # launch. Reap empties past the window but never a non-empty log.
        module = self.load()
        module.PROXY_LOG_RETENTION_SECONDS = 3600
        with tempfile.TemporaryDirectory() as directory:
            os.environ['TMPDIR'] = directory
            os.environ.pop('TMUX_TMPDIR', None)
            self.addCleanup(os.environ.pop, 'TMPDIR', None)
            now = time.time()
            old_empty = Path(directory) / 'future-code-proxy-11111.log'
            old_empty.write_bytes(b'')
            os.utime(old_empty, (now - 7200, now - 7200))
            fresh_empty = Path(directory) / 'future-code-proxy-22222.log'
            fresh_empty.write_bytes(b'')
            old_nonempty = Path(directory) / 'future-code-proxy-33333.log'
            old_nonempty.write_bytes(b'traceback: boom')
            os.utime(old_nonempty, (now - 7200, now - 7200))
            unrelated = Path(directory) / 'something-else.log'
            unrelated.write_bytes(b'')
            os.utime(unrelated, (now - 7200, now - 7200))
            removed = module.reap_proxy_logs(now=now)
            self.assertIn(str(old_empty), removed)
            self.assertFalse(old_empty.exists(), 'old empty proxy log must be removed')
            self.assertTrue(fresh_empty.exists(), 'fresh empty proxy log must be kept')
            self.assertTrue(old_nonempty.exists(), 'non-empty log must never be removed')
            self.assertTrue(unrelated.exists(), 'unrelated files must never be removed')

    def test_wait_and_reap_runs_while_child_is_alive_and_returns_its_code(self):
        # maybe_gc only fires on session creation, so a long-lived persistent
        # session (hours to days) never reaps. wait_and_reap must keep the sweep
        # alive while the child runs, return the child's exit code promptly once
        # it exits, and never disturb the live child. Observed in production:
        # .last-gc >26h stale while two 1-day agents ran.
        module = self.load()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            base.chmod(0o700)
            os.environ['FUTURE_CODE_SESSION_DIR'] = str(base)
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            module.WORKER_REAP_INTERVAL_SECONDS = 0  # reap on every tick
            module.WORKER_REAP_TICK_SECONDS = 0.05
            module.SESSION_RETENTION_SECONDS = 0
            module.SESSION_MIN_RETAINED_SECONDS = 0
            module.SESSION_MAX_RETAINED = 200
            now = time.time()
            dead = self.fake_session(base, 'a' * 16, 'EXITED', now - 100, now)
            proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(0.4)'])
            code = module.wait_and_reap(proc, base)
            self.assertEqual(code, 0)
            self.assertFalse(dead.exists(), 'a dead session must be reaped while a child is alive')

    def test_wait_and_reap_returns_failure_exit_code(self):
        module = self.load()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            base.chmod(0o700)
            os.environ['FUTURE_CODE_SESSION_DIR'] = str(base)
            self.addCleanup(os.environ.pop, 'FUTURE_CODE_SESSION_DIR', None)
            module.WORKER_REAP_TICK_SECONDS = 0.05
            proc = subprocess.Popen([sys.executable, '-c', 'import sys; sys.exit(7)'])
            self.assertEqual(module.wait_and_reap(proc, base), 7)


if __name__ == '__main__':
    unittest.main()
