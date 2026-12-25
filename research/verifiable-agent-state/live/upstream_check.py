"""Run offline upstream checks on trusted, unpacked copies of the three sdists.

Use a clean CPython 3.12 venv with the exact dependencies in REQUIREMENTS.
Run that interpreter on upstream_check.py ROOT with stripped source trees
at ROOT/click, ROOT/jinja2 and ROOT/werkzeug. No project is installed.
Only run reviewed package sources and tests. This is process and dependency
isolation with Python networking disabled, not a sandbox for arbitrary code.
"""
import argparse
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

REQUIREMENTS = """pytest==7.1.3 MarkupSafe==2.1.5 attrs==23.2.0 packaging==24.2
iniconfig==2.0.0 pluggy==1.5.0 pytest-socket==0.7.0 pytest-xprocess==0.23.0
psutil==5.9.8 py==1.11.0 ephemeral-port-reserve==1.1.4 tomli==2.0.1 pytest-timeout==2.3.1"""
PROJECTS = {"click": "8.1.3", "jinja2": "3.1.2", "werkzeug": "2.2.3"}

# Apply also during collection and to the Python subprocess in Click's import
# test. Local socket pairs are needed by asyncio. No live server tests run.
GUARD = """
import sys
def offline(event, args):
    if event == 'socket.__new__' and args[1] != 1:
        raise PermissionError('IP socket disabled')
    if event.startswith(('socket.getaddrinfo', 'socket.gethostby', 'socket.getnameinfo')):
        raise PermissionError('network lookup disabled')
sys.addaudithook(offline)
"""


def run(root, package):
    source = root / package
    if not (source / "src" / package / "__init__.py").is_file():
        raise ValueError(f"missing src tree in {source}")
    if not (source / "tests").is_dir() or any(p.is_symlink() for p in source.rglob("*")):
        raise ValueError(f"expected unpacked tests without symlinks in {source}")
    with TemporaryDirectory(prefix="migration-tests-") as td:
        work = Path(td)
        project = work / package
        shutil.copytree(source, project, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".pytest_cache"))
        (work / "sitecustomize.py").write_text(GUARD)
        env = {"PATH": str(Path(sys.executable).parent) + ":/usr/bin:/bin",
               "HOME": td, "TMPDIR": td, "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1",
               "PYTHONPATH": os.pathsep.join([td, str(project / "src")]),
               "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "LC_ALL": "C.UTF-8", "LANG": "C.UTF-8"}
        # Plain mode runs Python assertions without pytest's deprecated AST rewrite.
        args = [sys.executable, "-m", "pytest", "-q", "--assert=plain", "--tb=short",
                "-p", "no:cacheprovider", "-p", "pytest_socket", "-p", "pytest_timeout",
                "--disable-socket", "--allow-unix-socket"]
        if package == "werkzeug":
            args += ["-m", "not dev_server"]
            # Report these Python 3.12 deprecations instead of treating them as
            # test errors. Other upstream warning filters remain in force.
            for prefix in ("ast.Str is deprecated", "Attribute s is deprecated",
                           "'pkgutil.get_loader' is deprecated"):
                args.extend(["-W", f"default:{prefix}:DeprecationWarning"])
        result = subprocess.run([*args, "tests"], cwd=project, env=env, text=True,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=240)
        if result.returncode:
            print(result.stdout[-4000:], file=sys.stderr)
            raise RuntimeError(f"{package}: pytest exited {result.returncode}")
        last = result.stdout.strip().splitlines()[-1]
        stats = {k: int(n) for n, k in re.findall(
            r"(\d+) (passed|skipped|xfailed|xpassed|deselected|warning)s?", last)}
        if not stats.get("passed"):
            raise RuntimeError(f"unexpected pytest summary: {last}")
        return {"version": PROJECTS[package], **stats}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    root = parser.parse_args().root.resolve()
    if sys.prefix == sys.base_prefix or sys.version_info[:2] != (3, 12) or not __debug__:
        raise RuntimeError("use an unoptimized CPython 3.12 virtual environment")
    for dep in REQUIREMENTS.split():
        name, expected = dep.split("==")
        if version(name) != expected:
            raise RuntimeError(f"expected {dep}")
    print(json.dumps({name: run(root, name) for name in PROJECTS}, indent=2))


if __name__ == "__main__":
    main()
