"""Build zoo-hub-<version>.vsix in the repo root from the recorded lockfile and the pinned vsce.

    python scripts/build.py

Needs Python 3.10+, Node 22+ and npm. Deletes any zoo-hub-*.vsix in the repo root first. Prints only the
package path on stdout; status lines go to stderr; details in zoohub-build.log in the system temp folder.
Exit code 0 only on success.
"""
import datetime
import json
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOG = Path(tempfile.gettempdir()) / "zoohub-build.log"


def status(line):
    print(line, file=sys.stderr, flush=True)


def fail(message):
    status(f"FAIL  build: {message}")
    sys.exit(1)


def log(text):
    with LOG.open("a", encoding="utf-8") as handle:
        handle.write(text)


def run(what, command):
    started = time.monotonic()
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, errors="replace")
    output = result.stdout + result.stderr
    log(f"-- {what}: {' '.join(command)}\n{output}\n")
    if result.returncode != 0:
        status(f"FAIL  build: {what} (exit {result.returncode}) - see {LOG}")
        for line in [line for line in output.splitlines() if line.strip()][-6:]:
            status(f"      {line}")
        sys.exit(1)
    status(f"ok    build: {what} ({time.monotonic() - started:.0f} s)")


def main():
    LOG.write_text(f"== {datetime.datetime.now().isoformat()} on {platform.node()}\n", encoding="utf-8")
    # Prevent the installer or CI from using a stale package after build failure.
    for stale in ROOT.glob("zoo-hub-*.vsix"):
        stale.unlink()
    npm = shutil.which("npm")
    if not npm:
        fail("npm not found (install Node.js 22 or later)")
    node = shutil.which("node")
    node_version = ""
    if node:
        probe = subprocess.run([node, "--version"], capture_output=True, text=True, errors="replace")
        node_version = probe.stdout.strip() if probe.returncode == 0 else ""
    match = re.match(r"^v(\d+)\.", node_version)
    if not match or int(match.group(1)) < 22:
        fail(f"Node.js 22 or later required (found '{node_version}')")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    vsix = ROOT / f"zoo-hub-{version}.vsix"
    run("npm ci", [npm, "ci", "--no-audit", "--no-fund", "--loglevel=error"])
    run("package", [npm, "exec", "--no", "--", "vsce", "package", "--out", str(vsix)])
    if not vsix.is_file():
        fail(f"package step did not write {vsix}")
    status(f"ok    built zoo-hub {version}")
    # Redirected stdout otherwise uses the ANSI code page and fails on non-ANSI checkout paths.
    sys.stdout.reconfigure(encoding="utf-8")
    print(vsix, flush=True)


if __name__ == "__main__":
    main()
