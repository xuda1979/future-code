"""Exercise the real shell launcher and local proxy without upstream requests."""
import json
import os
from pathlib import Path
import re
import select
import selectors
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

LAUNCHER = Path(__file__).resolve().parents[2] / "future-code.sh"


@unittest.skipUnless(os.name == "posix", "POSIX launcher")
class LauncherLifecycle(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="launcher-lifecycle-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config = self.root / "fixture.env"
        self.config.write_text("FUTURE_CODE_API_KEY=offline-fixture\n"
                               "FUTURE_CODE_BASE_URL=http://127.0.0.1:1\n"
                               "FUTURE_CODE_MODEL=offline-fixture\n")
        self.binary = self.root / "binary"
        self.record = self.root / "record.json"
        self.child = self.root / "child.json"

    def launch(self, code, stdin=None):
        self.binary.write_text(f"#!{sys.executable}\n" + code)
        self.binary.chmod(0o700)
        env = {**os.environ, "FUTURE_CODE_CONFIG_FILE": str(self.config),
               "FUTURE_CODE_BIN": str(self.binary), "TMPDIR": str(self.root)}
        proc = subprocess.Popen(["bash", str(LAUNCHER), "fixture-argument"], env=env,
                                stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, start_new_session=True)
        self.addCleanup(self.cleanup_group, proc)
        return proc

    @staticmethod
    def cleanup_group(proc):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate(timeout=5)

    def assert_proxy_stopped(self, stderr):
        endpoint = re.search(r"proxy ready on (http://127\.0\.0\.1:\d+)", stderr)
        self.assertIsNotNone(endpoint, stderr)
        with self.assertRaises((urllib.error.URLError, TimeoutError, ConnectionError)):
            urllib.request.urlopen(endpoint.group(1) + "/health", timeout=1)

    @staticmethod
    def _proxy_pid_on(port):
        """PID of the process currently listening on 127.0.0.1:port, or None."""
        try:
            out = subprocess.run(["lsof", "-nP", "-tiTCP:%d" % port, "-sTCP:LISTEN"],
                                 capture_output=True, text=True, timeout=5).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        for line in out.split():
            if line.isdigit():
                return int(line)
        return None

    def health_ok(self, endpoint, timeout=0.5):
        try:
            return urllib.request.urlopen(endpoint + "/health", timeout=timeout).status == 200
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            return False

    def test_respawn_supervisor_replaces_a_crashed_proxy(self):
        # Regression (2026-12-17, live): the wrapper started the loopback proxy
        # with a bare `python3 &` and never restarted it. When the proxy died
        # (OOM/crash) the session hammered a closed socket for hours (observed:
        # 345 ECONNREFUSED retries over ~2h49m). The wrapper must respawn the
        # proxy while the binary lives, and must not orphan a respawned proxy
        # after exit.
        self.child.unlink(missing_ok=True)
        code = ("import json,os,time\nfrom pathlib import Path\n"
                f"Path({str(self.child)!r}).write_text(json.dumps(os.getpid()))\n"
                "while True: time.sleep(0.02)\n")
        proc = self.launch(code)
        stderr_lines = []
        try:
            # Wait for the binary to start and the proxy to be ready. Read the
            # launcher banner off stderr incrementally to learn the port.
            import selectors
            sel = selectors.DefaultSelector()
            sel.register(proc.stderr, selectors.EVENT_READ)
            endpoint = None
            deadline = time.monotonic() + 15
            buf = ""
            while endpoint is None and time.monotonic() < deadline:
                if not select.select([proc.stderr], [], [], 0.1)[0]:
                    stderr_lines.append(buf); buf = ""; continue
                chunk = proc.stderr.readline()
                if not chunk:
                    break
                buf += chunk
                m = re.search(r"proxy ready on (http://127\.0\.0\.1:\d+)", chunk)
                if m:
                    endpoint = m.group(1)
            self.assertIsNotNone(endpoint, "proxy never became ready: " + buf)
            port = int(re.search(r":(\d+)$", endpoint).group(1))
            self.assertTrue(self.health_ok(endpoint), "proxy not healthy after ready")
            first = self._proxy_pid_on(port)
            self.assertIsNotNone(first, "could not find proxy pid on port %d" % port)
            # Crash the proxy and prove the supervisor brings a new one up.
            os.kill(first, signal.SIGKILL)
            respawned = None
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                pid = self._proxy_pid_on(port)
                if pid is not None and pid != first and self.health_ok(endpoint):
                    respawned = pid
                    break
                time.sleep(0.05)
            self.assertIsNotNone(respawned, "proxy did not respawn after crash")
        finally:
            proc.terminate()
            try:
                proc.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=5)
        # After the wrapper exits, neither the proxy nor the supervisor remains.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and self._proxy_pid_on(port) is not None:
            time.sleep(0.05)
        self.assertIsNone(self._proxy_pid_on(port), "respawned proxy orphaned after exit")
        with self.assertRaises((urllib.error.URLError, TimeoutError, ConnectionError, OSError)):
            urllib.request.urlopen(endpoint + "/health", timeout=1)

    def test_exit_reaps_proxy_and_preserves_status_arguments_and_stdin(self):
        code = ("import json,sys\nfrom pathlib import Path\n"
                f"Path({str(self.record)!r}).write_text(json.dumps([sys.argv[1:],sys.stdin.read()]))\n"
                "sys.exit(37)\n")
        proc = self.launch(code, subprocess.PIPE)
        _, stderr = proc.communicate("terminal input\n", timeout=10)
        self.assertEqual(proc.returncode, 37)
        args, stdin = json.loads(self.record.read_text())
        self.assertEqual(args[-1], "fixture-argument")
        self.assertEqual(stdin, "terminal input\n")
        self.assert_proxy_stopped(stderr)

    def test_wrapper_forwards_signals_waits_for_child_and_reaps_proxy(self):
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=sig.name):
                self.child.unlink(missing_ok=True)
                self.record.unlink(missing_ok=True)
                code = ("import json,os,signal,time\nfrom pathlib import Path\n"
                        "def stop(sig, frame):\n"
                        f"    Path({str(self.record)!r}).write_text(str(sig))\n"
                        "    raise SystemExit(128+sig)\n"
                        "signal.signal(signal.SIGINT,stop)\nsignal.signal(signal.SIGTERM,stop)\nsignal.signal(signal.SIGHUP,stop)\n"
                        f"Path({str(self.child)!r}).write_text(json.dumps(os.getpid()))\n"
                        "while True: time.sleep(0.02)\n")
                proc = self.launch(code)
                deadline = time.monotonic() + 10
                while not self.child.exists() and proc.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(self.child.exists(), "binary did not start")
                child_pid = json.loads(self.child.read_text())
                proc.send_signal(sig)
                _, stderr = proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 128 + sig)
                self.assertEqual(self.record.read_text(), str(int(sig)))
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)
                self.assert_proxy_stopped(stderr)


if __name__ == "__main__":
    unittest.main()
