"""Put the newest t3code-custom web UI into the installed app, without restarting T3.

The T3 sidebar's "Upgrade frontend" button runs this. It builds apps/web and copies it over the
web files of the release the backend is running from, which the open window and phones read.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from t3_release import ROOT, output, run

# Built on whichever machine compute picks, with its own fresh install, so the button neither
# heats this PC nor depends on its node_modules.
BUILD = (
    'export PATH="$HOME/.local/share/vite-plus/bin:$PATH" && vp install --frozen-lockfile'
    " && cd apps/web && T3CODE_WEB_SOURCEMAP=false vp run build"
)


def release_of(command_line):
    """The installed release folder a backend command line was started from."""
    match = re.search(
        r'([A-Za-z]:[^":]*)[\\/]apps[\\/]server[\\/]dist[\\/]bin\.mjs', command_line
    )
    if not match or not (Path(match[1]) / "revision.txt").is_file():
        raise RuntimeError("Error: T3 is not running from an installed release")
    return Path(match[1])


def running_release():
    runtime = Path.home() / ".t3/userdata/server-runtime.json"
    pid = int(json.loads(runtime.read_text())["pid"])
    return release_of(
        output(
            "powershell",
            "-NoProfile",
            "-Command",
            f"(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine",
        )
    )


def require_frontend_only(repo, installed, revision):
    """A newer web UI must not get ahead of the backend it talks to."""
    git = ["git", "-C", str(repo)]
    if subprocess.run([*git, "merge-base", "--is-ancestor", installed, revision]).returncode:
        raise RuntimeError("Error: the checkout does not contain the installed build")
    contracts = subprocess.run(
        [
            *git,
            "diff",
            "--name-only",
            installed,
            revision,
            "--",
            "packages/contracts/src",
            ":(exclude)*.test.ts",
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if contracts:
        raise RuntimeError(
            "Error: this update changes the backend too. Use Upgrade backend."
        )


def publish(dist, release):
    """Copy a web build into a release. Old hashed assets stay for pages still open."""
    client = release / "apps/server/dist/client"
    index = dist / "index.html"
    if not index.is_file() or not (client / "index.html").is_file():
        raise RuntimeError("Error: missing index.html in the web build or the release")
    # Copy this back over client/index.html to return to the previous UI.
    if (client / "index.html").read_bytes() != index.read_bytes():
        shutil.copyfile(client / "index.html", release / "index.previous.html")
    # index.html goes last: the open window reloads as soon as it changes.
    files = sorted(
        (p for p in dist.rglob("*") if p.is_file() and p.suffix != ".map"),
        key=lambda p: p == index,
    )
    copied = 0
    for source in files:
        target = client / source.relative_to(dist)
        if target.is_file():
            # The release build put its own icons at the top level; keep them.
            if source.parent == dist and source.suffix in (".png", ".ico"):
                continue
            if target.read_bytes() == source.read_bytes():
                continue
        target.parent.mkdir(parents=True, exist_ok=True)
        staged = target.with_name(target.name + ".tmp")
        shutil.copyfile(source, staged)
        os.replace(staged, target)
        copied += 1
    return copied


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--built", action="store_true", help="skip the web build")
    parser.add_argument(
        "--into",
        type=Path,
        help="publish into this release folder instead of the running one",
    )
    args = parser.parse_args()
    release = args.into or running_release()
    installed = (release / "revision.txt").read_text().strip()
    revision = output("git", "rev-parse", "HEAD")
    run("git", "diff", "--quiet", "HEAD")
    require_frontend_only(ROOT, installed, revision)
    if not args.built:
        shutil.rmtree(ROOT / "apps/web/dist", ignore_errors=True)
        run(shutil.which("compute") or "compute", "--out", "apps/web/dist/**", BUILD)
        if output("git", "rev-parse", "HEAD") != revision:
            raise RuntimeError("Error: the checkout changed during the build")
    copied = publish(ROOT / "apps/web/dist", release)
    (release / "frontend-revision.txt").write_text(revision)
    print(f"Published frontend {revision[:12]} into {release.name} ({copied} files)")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        raise SystemExit(1)
