"""Put trunk's T3 on every server: GitHub builds it, this installs exactly those bytes.

The hosts are the Linux entries of tokens-and-context/harness/hosts.json (all but CI
runner accounts), the builder first. A new server is one entry there.
"""

import argparse
import hashlib
import json
import os
import shlex
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path


ROOT = Path(os.environ.get("T3_CUSTOM_ROOT") or Path(__file__).resolve().parents[1])
LIVE_GUARD = Path(
    os.environ.get(
        "LIVE_GUARD_SCRIPT",
        str(Path.home() / "Projects/tokens-and-context/tools/live-guard.ts"),
    )
)


TOKENS = Path.home() / "Projects/tokens-and-context"


def fleet_list():
    """The host list on trunk, so a stale checkout cannot publish to yesterday's fleet."""
    override = os.environ.get("T3_FLEET_HOSTS")
    if override:
        return Path(override).read_text()
    git = ["git", "-C", str(TOKENS)]
    subprocess.run([*git, "fetch", "-q", "origin", "main"], check=True)
    return subprocess.run(
        [*git, "show", "origin/main:harness/hosts.json"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def fleet():
    hosts = [
        h
        for h in json.loads(fleet_list())["hosts"]
        if h["platform"] == "linux" and h.get("role") != "runner"
    ]
    if not hosts:
        raise RuntimeError("No T3 hosts in harness/hosts.json")
    return sorted(hosts, key=lambda h: not h.get("builder"))


def remote(host, script):
    """ssh argv running `script` as the host's T3 account (passwordless sudo if the login differs)."""
    command = shlex.quote(
        'cd "$HOME" && export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH" && ' + script
    )
    user = shlex.quote(host["user"])
    return [
        "ssh",
        "-o",
        "BatchMode=yes",
        host["ssh"],
        f'if [ "$(id -un)" = {user} ]; then exec bash -c {command}; else exec sudo -n -u {user} -H bash -c {command}; fi',
    ]


def helper_call(host, release, action, helper):
    print(f"{host['name']}: {action}", flush=True)
    run(*remote(host, f"python3 - {release} {action}"), input=helper)


def stage_fleet(hosts, release, helper, archive=None):
    """Put the release on every host and boot it there in isolation, switching nothing."""
    first = hosts[0]
    for host in hosts:
        if archive:
            with open(archive, "rb") as stream:
                run(*remote(host, f"mkdir -p .cache && cat > .cache/{release}.tar.gz"), stdin=stream)
        try:
            helper_call(host, release, "stage", helper)
        except subprocess.CalledProcessError as error:
            if error.returncode != 3 or host is first:
                raise
            seed_dependencies(first, host, release, helper)
            helper_call(host, release, "stage", helper)


def seed_dependencies(source, host, release, helper):
    """A host with no matching native packages takes the first host's, byte for byte."""
    print(f"{host['name']}: copying runtime packages from {source['name']}", flush=True)
    with tempfile.TemporaryFile() as packed:
        run(*remote(source, f"python3 - {release} deps"), input=helper, stdout=packed)
        packed.seek(0)
        run(*remote(host, f"mkdir -p .cache && cat > .cache/{release}.deps.tar.gz"), stdin=packed)


QUIET_WAIT = 3 * 60


def wait_until_quiet(hosts, release, helper):
    """Switching restarts T3, which cuts every turn and helper, so it waits a little for a moment
    without any. Then it goes ahead: what it cuts is continued, each helper by its id."""
    deadline = time.monotonic() + QUIET_WAIT
    for host in hosts:
        while time.monotonic() < deadline:
            try:
                helper_call(host, release, "quiet", helper)
                break
            except subprocess.CalledProcessError as error:
                if error.returncode != 5:
                    raise
            time.sleep(30)


def activate_fleet(hosts, release, helper):
    """One host at a time, the builder (it also runs the live game servers) last. Each must be
    healthy with its threads resumed before the next. If one fails, all go back; if one is
    recording a game, the others stay updated and the next run finishes the rollout."""
    done = []
    try:
        for host in reversed(hosts):
            helper_call(host, release, "activate", helper)
            done.append(host)
    except BaseException as error:
        if isinstance(error, subprocess.CalledProcessError) and error.returncode == 4:
            raise RuntimeError(f"{host['name']} is recording a game; run t3:release again later")
        for host in reversed(done):
            try:
                helper_call(host, release, "rollback", helper)
            except Exception as error:
                print(f"{host['name']}: rollback failed: {error}", flush=True)
        raise


def live_guard(*guard_args):
    bun = "bun.exe" if os.name == "nt" else "bun"
    proc = subprocess.run(
        [bun, str(LIVE_GUARD), *guard_args],
        capture_output=True,
        text=True,
    )
    return proc


def remote_t3_revision(host):
    try:
        return output(
            *remote(
                host,
                "python3 -c "
                + shlex.quote(
                    "import json, pathlib, subprocess\n"
                    "pid=subprocess.check_output(['systemctl','--user','show','t3','-p','MainPID','--value'],text=True).strip()\n"
                    "args=pathlib.Path('/proc',pid,'cmdline').read_bytes().decode().split(chr(0))\n"
                    "root=next(pathlib.Path(a).parent for a in args if a.endswith('/bin.mjs'))\n"
                    "print(json.loads((root/'release.json').read_bytes())['revision'])\n"
                ),
            )
        ).strip()
    except Exception:
        return ""


def run(*command, cwd=ROOT, **kwargs):
    return subprocess.run(command, cwd=cwd, check=True, **kwargs)


def output(*command):
    return run(*command, capture_output=True, text=True).stdout.strip()


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def inventory(directory):
    return {
        p.relative_to(directory).as_posix(): sha(p)
        for p in sorted(directory.rglob("*"))
        if p.is_file() and p.suffix != ".map"
    }


PROBE = """
from pathlib import Path
import hashlib, json, subprocess, urllib.request
pid=subprocess.check_output(["systemctl","--user","show","t3","-p","MainPID","--value"],text=True).strip()
args=Path("/proc",pid,"cmdline").read_bytes().decode().split(chr(0))
root=next(Path(arg).parent for arg in args if arg.endswith("/bin.mjs"))
manifest=json.loads((root/"release.json").read_bytes())
for path,digest in manifest["files"].items():
    if hashlib.sha256((root/path).read_bytes()).hexdigest()!=digest:
        raise RuntimeError(path)
with urllib.request.urlopen("http://127.0.0.1:3773/",timeout=10) as response:
    assert hashlib.sha256(response.read()).hexdigest()==manifest["files"]["client/index.html"]
print(json.dumps({"revision":manifest["revision"],"files":len(manifest["files"])}))
"""


def check_hosts():
    """What each server runs, with every file of that release checked against its manifest."""
    for host in fleet():
        running = json.loads(output(*remote(host, "python3 -c " + shlex.quote(PROBE))))
        print(f"{host['name']} runs {running['revision'][:12]}, {running['files']} files verified", flush=True)


def pack(revision, folder):
    """The built server as one archive with a manifest of every file in it."""
    web = ROOT / "apps/web/dist"
    server = ROOT / "apps/server/dist"
    if not (server / "bin.mjs").is_file() or not (web / "index.html").is_file():
        raise RuntimeError("Incomplete build")
    if sha(web / "index.html") != sha(server / "client/index.html") or inventory(
        web / "assets"
    ) != inventory(server / "client/assets"):
        raise RuntimeError("Server client differs from the web build")
    dependencies = json.loads(
        output(
            "node",
            "--input-type=module",
            "-e",
            """
import {selectCliRuntimeExternalDependencies as external} from './scripts/lib/cli-external-packages.ts';
import p from './apps/server/package.json' with {type:'json'};
import fs from 'node:fs';
console.log(JSON.stringify(Object.fromEntries(Object.keys(external(p.dependencies)).map(n =>
 [n,JSON.parse(fs.readFileSync('apps/server/node_modules/'+n+'/package.json')).version]))));
""",
        )
    )
    files = inventory(server)
    encoded = json.dumps(
        {"revision": revision, "files": files, "dependencies": dependencies}, sort_keys=True
    ).encode()
    release = release_name(revision, encoded)
    if output("git", "rev-parse", "HEAD") != revision:
        raise RuntimeError("Checkout changed during build")
    run("git", "diff", "--quiet", "HEAD")
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "release.json").write_bytes(encoded)
    archive = folder / f"{release}.tar.gz"
    with tarfile.open(archive, "w:gz", compresslevel=2) as tar:
        for entry in files:
            tar.add(server / entry, arcname=entry)
        tar.add(folder / "release.json", arcname="release.json")
    print("Packed", release, flush=True)


def release_name(revision, encoded):
    return revision[:12] + "-" + hashlib.sha256(encoded).hexdigest()[:12]


REPO = "Noisemaker111/t3code-custom"
TRUNK = "feat/workspace-tabs"


def built_on_github(revision, folder):
    """The archive GitHub built from this commit, building it first when there is none."""

    def runs():
        found = json.loads(
            output(
                "gh", "run", "list", "--repo", REPO, "--workflow", "server-build",
                "--commit", revision, "--limit", "5", "--json", "databaseId,status,conclusion",
            )
        )
        return [r for r in found if r["status"] != "completed" or r["conclusion"] == "success"]

    if not runs():
        run("gh", "workflow", "run", "server-build", "--repo", REPO, "--ref", TRUNK)
        deadline = time.monotonic() + 60
        while not runs():
            if time.monotonic() > deadline:
                raise RuntimeError("GitHub did not start the build. Trunk may have moved: pull and retry")
            time.sleep(4)
    build = str(runs()[0]["databaseId"])
    print("GitHub builds it: run", build, flush=True)
    run("gh", "run", "watch", build, "--repo", REPO, "--exit-status", "--interval", "10", stdout=subprocess.DEVNULL)
    run("gh", "run", "download", build, "--repo", REPO, "--name", "server", "--dir", str(folder))
    (archive,) = folder.glob("*.tar.gz")
    release = archive.name.removesuffix(".tar.gz")
    with tarfile.open(archive) as tar:
        encoded = tar.extractfile("release.json").read()
    if json.loads(encoded)["revision"] != revision or release_name(revision, encoded) != release:
        raise RuntimeError("GitHub built another commit")
    return archive, release


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--stage",
        action="store_true",
        help="test every host in isolation without switching any installation",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="show the revision each server runs and verify its files",
    )
    parser.add_argument(
        "--rollback",
        action="store_true",
        help="allow deploying an older trunk commit when deliberately rolling back",
    )
    parser.add_argument(
        "--reason",
        default="",
        help="plain reason recorded with --rollback",
    )
    parser.add_argument(
        "--no-fetch",
        action="store_true",
        help="skip git fetch origin before live-guard check",
    )
    parser.add_argument("--pack", metavar="FOLDER", help="only pack what is already built")
    args = parser.parse_args()
    if args.pack:
        pack(output("git", "rev-parse", "HEAD"), Path(args.pack))
        return
    if args.check:
        check_hosts()
        return
    revision = output("git", "rev-parse", "HEAD")
    run("git", "diff", "--quiet", "HEAD")
    hosts = fleet()
    checked = None
    if not args.stage:
        live_sha = remote_t3_revision(hosts[0])
        gargs = [
            "check",
            "--repo",
            str(ROOT),
            "--target",
            "t3code-custom/dev-box",
            "--commit",
            revision,
            "--require-clean",
            *(["--live-sha", live_sha] if live_sha else []),
            *(["--no-fetch"] if args.no_fetch else []),
            *(
                ["--rollback", *(["--reason", args.reason] if args.reason else [])]
                if args.rollback
                else []
            ),
            "--json",
        ]
        gres = live_guard(*gargs)
        try:
            checked = json.loads((gres.stdout or "").strip())
        except Exception:
            checked = None
        if gres.returncode != 0 or not checked or not checked.get("ok"):
            detail = (
                "\n".join(checked.get("errors", []))
                if isinstance(checked, dict) and checked.get("errors")
                else (gres.stderr or gres.stdout or "live-guard refused release").strip()
            )
            raise RuntimeError(detail)
    helper = Path(__file__).with_name("t3_remote.py").read_bytes()
    if not args.stage:
        # Start nothing while any host is recording a game.
        for host in hosts:
            helper_call(host, revision[:12] + "-000000000000", "ready", helper)
    with tempfile.TemporaryDirectory() as tmp:
        archive, release = built_on_github(revision, Path(tmp))
        stage_fleet(hosts, release, helper, archive)
    if args.stage:
        return
    wait_until_quiet(hosts, release, helper)
    activate_fleet(hosts, release, helper)
    for host in hosts:
        if remote_t3_revision(host) != revision:
            raise RuntimeError(f"{host['name']} does not run this release")
        print(f"{host['name']} runs {release}", flush=True)
    record_release(checked, args.rollback, args.reason)


def record_release(checked, rollback, reason):
    if checked and checked.get("candidate"):
        rargs = [
            "record",
            "--repo",
            str(ROOT),
            "--target",
            "t3code-custom/dev-box",
            "--commit",
            checked["candidate"],
            *(["--prev", checked["live"]] if checked.get("live") else []),
            "--action",
            "rollback" if rollback else "deploy",
            *(["--reason", reason] if reason else []),
        ]
        live_guard(*rargs)


if __name__ == "__main__":
    main()
