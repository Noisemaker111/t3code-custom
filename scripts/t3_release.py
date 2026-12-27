"""Put trunk's T3 on every server: GitHub builds it, this installs exactly those bytes.

`--pc` builds here instead and also updates the PC's own T3 ("Old PC chats").

The hosts are the Linux entries of tokens-and-context/harness/hosts.json (all but CI
runner accounts), the builder first. A new server is one entry there.
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
import uuid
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


def check_labs(sync):
    # Resolve the fork's own dependencies (including the Windows policy reader).
    server = ROOT / "apps/server"
    with tempfile.TemporaryDirectory(prefix=".labs-", dir=server) as directory:
        temp = Path(directory)
        entry = temp / "labs.mjs"
        entry.write_text(
            Path(__file__)
            .with_name("t3_labs.mjs")
            .read_text()
            .replace('"./src/cli/thread.ts"', '"../src/cli/thread.ts"')
        )
        bundle = temp / "main.mjs"
        externals = [
            "node-pty",
            "koffi",
            "ffi-rs",
            "playwright-core",
            "@cursor/sdk",
            "@ff-labs/fff-node",
            "onnxruntime-node",
            "transcribe-cpp",
        ]
        run(
            "bun",
            "build",
            entry,
            "--target",
            "node",
            "--outfile",
            bundle,
            *["--external=" + dep for dep in externals],
            cwd=server,
        )
        local = json.loads(
            run(
                "node",
                bundle,
                env={**os.environ, "T3CODE_HOME": str(Path.home() / ".t3")},
                capture_output=True,
                text=True,
            ).stdout
        )
        desired = shlex.quote(json.dumps(local if sync else {}))
        # Keep the short-lived session and its credentials on the host.
        for host in fleet():
            theirs = json.loads(
                run(
                    *remote(
                        host,
                        """set -eu
mkdir -p "$HOME/.cache"
tool=$(mktemp "$HOME/.cache/labs-XXXXXXXX.mjs")
trap 'rm -f "$tool"' EXIT
cat > "$tool"
T3CODE_HOME="$HOME/.t3" node "$tool" """
                        + desired,
                    ),
                    input=bundle.read_bytes(),
                    stdout=subprocess.PIPE,
                ).stdout
            )
            if local != theirs:
                raise RuntimeError(
                    f"Labs disagree on {host['name']}: "
                    + str(
                        [
                            k
                            for k in local.keys() | theirs.keys()
                            if local.get(k) != theirs.get(k)
                        ]
                    )
                )
        print(len(local), "Labs agree")


def stage_sandbox(installed):
    # The restricted token cannot follow desktop junctions into the development tree.
    # Copy only the external runtime packages, including their Windows dependencies.
    dest = installed / "sandbox"
    if dest.exists():
        if inventory(dest / "dist") != inventory(installed / "apps/server/dist"):
            raise RuntimeError("Sandbox payload mismatch")
        return
    deps = json.loads((installed / "release.json").read_bytes())["dependencies"]
    # A Windows 0700 temp directory blocks the restricted token's read grant.
    stage = installed / ("sandbox-" + uuid.uuid4().hex)
    stage.mkdir()
    try:
        shutil.copytree(installed / "apps/server/dist", stage / "dist")

        def copy_dep(parent, name, optional=False, ancestors=()):
            if (
                not name
                or ".." in name
                or ":" in name
                or name.startswith(("/", chr(92)))
            ):
                raise ValueError("Invalid package name")
            source = next(
                (
                    d / "node_modules" / name
                    for d in (parent, *parent.parents)
                    if (d / "node_modules" / name / "package.json").is_file()
                ),
                None,
            )
            if source is None:
                if optional:
                    return
                raise RuntimeError("Missing Windows dependency: " + name)
            source = source.resolve()
            pkg = json.loads((source / "package.json").read_bytes())
            if optional and any(
                field in pkg and value not in pkg[field]
                for field, value in [("os", "win32"), ("cpu", "x64")]
            ):
                return
            if not ancestors and pkg["version"] != deps[name]:
                raise RuntimeError("Version mismatch for " + name)
            target = stage / "node_modules" / name
            for base in (*ancestors, stage):
                existing = base / "node_modules" / name
                if existing.exists():
                    if (
                        json.loads((existing / "package.json").read_bytes())["version"]
                        == pkg["version"]
                    ):
                        return
                    target = ancestors[0] / "node_modules" / name
                    break
            shutil.copytree(
                source, target, ignore=shutil.ignore_patterns("node_modules")
            )
            extras = pkg.get("optionalDependencies", {})
            for child in {**pkg.get("dependencies", {}), **extras}:
                copy_dep(source, child, child in extras, (target, *ancestors))

        for name in deps:
            copy_dep(ROOT / "apps/server", name)
        stage.rename(dest)
    except BaseException:
        shutil.rmtree(stage)
        raise


def sandbox_launcher(installed):
    runtime = Path((installed / "runtime.txt").read_text(encoding="utf-8-sig").strip())
    exe = runtime / "electron.exe"
    entry = installed / "sandbox/dist/bin.mjs"
    if not exe.is_file() or not entry.is_file():
        raise RuntimeError("Missing sandbox runtime or server")
    cmd = installed.parent.parent / "sandbox.cmd"
    content = "\r\n".join(
        [
            "@echo off",
            "setlocal EnableExtensions DisableDelayedExpansion",
            'set "ELECTRON_RUN_AS_NODE=1"',
            'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
            'set "T3CODE_CLI_PATH=%~f0"',
            'if not defined T3CODE_HOME set "T3CODE_HOME=%USERPROFILE%\\.t3-pc-sandbox"',
            f'"{exe}" "{entry}" %*',
            "",
        ]
    )
    return cmd, content.encode("utf-8")


def pin_sandbox(installed):
    stage_sandbox(installed)
    cmd, content = sandbox_launcher(installed)
    tmp = cmd.with_suffix(".cmd.tmp")
    tmp.write_bytes(content)
    os.replace(tmp, cmd)


def selected_directory(settings, key, source, bundled):
    selection = settings.get(key)
    if not selection:
        return bundled
    actual = Path(selection["directory"])
    if actual.samefile(bundled):
        return bundled
    if actual.samefile(source):
        return source
    raise RuntimeError("Unexpected desktop source for " + key)


def verify_mobile(files):
    # Check the actual upstream for the iPhone tunnel, including the immutable
    # bundle. The external Access login page is not an app response.
    home = Path.home()
    runtime = json.loads((home / ".t3/userdata/server-runtime.json").read_text())
    origin = runtime["origin"]
    ingress = output(
        str(home / ".local/bin/cloudflared.exe"),
        "tunnel",
        "--config",
        str(home / ".cloudflared/jons-pc-browse.yml"),
        "ingress",
        "rule",
        "https://t3.noisemakerjon.com",
    )
    if f"service: {origin}" not in [line.strip() for line in ingress.splitlines()]:
        raise RuntimeError("The T3 tunnel does not point to the running PC backend")
    with urllib.request.urlopen(origin + "/", timeout=10) as response:
        html = response.read()
        if not any(
            value in response.headers.get("Cache-Control", "")
            for value in ("no-cache", "no-store")
        ):
            raise RuntimeError("Mobile entry can be cached across releases")
    if hashlib.sha256(html).hexdigest() != files["client/index.html"]:
        raise RuntimeError("Mobile tunnel origin serves a different frontend")
    entry = re.search(rb'src="(/assets/index-[\w-]+\.js)"', html)
    if not entry:
        raise RuntimeError("Missing mobile entry script")
    for path in (entry[1].decode(), "/manifest.webmanifest"):
        with urllib.request.urlopen(origin + path, timeout=20) as response:
            if hashlib.sha256(response.read()).hexdigest() != files["client" + path]:
                raise RuntimeError("Mobile asset mismatch: " + path)
    print("Mobile tunnel origin, browser entry and manifest agree", flush=True)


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
print(json.dumps({"revision":manifest["revision"],"files":manifest["files"]}))
"""


def installed_release():
    launcher = sha(Path(os.environ["LOCALAPPDATA"]) / "CustomT3/Old PC chats.exe")
    releases = Path(os.environ["LOCALAPPDATA"]) / "CustomT3/releases"
    installed = next(
        (
            p.parent
            for p in sorted(releases.glob("*/Custom T3.exe"), reverse=True)
            if sha(p) == launcher
        ),
        None,
    )
    if not installed:
        raise RuntimeError("Unknown desktop launcher")
    return installed


def verify_live(files):
    installed = installed_release()
    if sha(installed / "apps/desktop/resources/icon.ico") != sha(
        ROOT / "assets/prod/t3-black-windows.ico"
    ):
        raise RuntimeError("Installed desktop window icon differs from T3 branding")
    if inventory(installed / "apps/server/dist") != files:
        raise RuntimeError("The PC launcher and build disagree")
    userdata = Path.home() / ".t3/userdata"
    settings = json.loads((userdata / "desktop-settings.json").read_text())
    bundled = installed / "apps/server/dist"
    backend_dir = selected_directory(
        settings, "customServer", ROOT / "apps/server/dist", bundled
    )
    frontend_dir = selected_directory(
        settings, "customFrontend", ROOT / "apps/web/dist", bundled / "client"
    )
    if sha(frontend_dir / "index.html") != files["client/index.html"] or inventory(
        frontend_dir / "assets"
    ) != inventory(bundled / "client/assets"):
        raise RuntimeError("The selected custom frontend and bundled assets differ")
    if inventory(installed / "sandbox/dist") != files:
        raise RuntimeError("Offline sandbox payload differs")
    cmd, expected = sandbox_launcher(installed)
    if not cmd.exists() or cmd.read_bytes() != expected:
        raise RuntimeError(
            "The offline sandbox launcher differs from the installed desktop"
        )
    runtime = json.loads((userdata / "server-runtime.json").read_text())
    pid = int(runtime["pid"])
    backend = json.loads(
        output(
            "pwsh",
            "-NoProfile",
            "-Command",
            f'$p=Get-CimInstance Win32_Process -Filter "ProcessId={pid}"; @{{cmd=$p.CommandLine; started=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress',
        )
    )
    path = backend_dir / "bin.mjs"
    if (
        str(path).lower() not in backend["cmd"].lower()
        or backend["started"] + 1000 < path.stat().st_mtime * 1000
    ):
        raise RuntimeError("PC backend has not reloaded the selected build yet")
    with urllib.request.urlopen(runtime["origin"], timeout=10) as response:
        if hashlib.sha256(response.read()).hexdigest() != files["client/index.html"]:
            raise RuntimeError("PC web entry differs")
    # After the reload check above: until the relaunch, the tunnel serves the old web files.
    verify_mobile(files)
    revision = (installed / "revision.txt").read_text().strip()
    for host in fleet():
        running = json.loads(output(*remote(host, "python3 -c " + shlex.quote(PROBE))))
        if revision != running["revision"]:
            raise RuntimeError(f"Desktop and {host['name']} releases have different revisions")
        payload = running["files"]
        drift = [k for k in files.keys() | payload.keys() if files.get(k) != payload.get(k)]
        if drift:
            raise RuntimeError(f"PC and {host['name']} differ: " + str(drift[:5]))
        print(f"PC launcher, web entry and running {host['name']} release agree")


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
    return archive, release, files, encoded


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
        "--built", action="store_true", help="publish already built and checked outputs"
    )
    parser.add_argument(
        "--stage",
        action="store_true",
        help="test every host in isolation without switching any installation",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="compare installed and running copies without changing settings",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="complete an interrupted installation from its verified manifest",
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
    parser.add_argument(
        "--pc",
        action="store_true",
        help="build on this computer and update its own T3 as well",
    )
    parser.add_argument("--pack", metavar="FOLDER", help="only pack what is already built")
    args = parser.parse_args()
    if args.pack:
        pack(output("git", "rev-parse", "HEAD"), Path(args.pack))
        return
    if args.resume and (args.check or args.stage or args.built):
        parser.error("--resume runs on its own")
    os.environ["PATH"] = (
        str(ROOT / "node_modules/.bin") + os.pathsep + os.environ["PATH"]
    )
    # Trunk may move between install and relaunch; --resume finishes what was installed.
    revision = (
        (installed_release() / "revision.txt").read_text().strip()
        if args.resume
        else output("git", "rev-parse", "HEAD")
    )
    web = ROOT / "apps/web/dist"
    server = ROOT / "apps/server/dist"
    if args.check:
        verify_live(inventory(server))
        check_labs(False)
        return
    run("git", "diff", "--quiet", "HEAD")
    # An installed release links to this checkout's node_modules, so it must outlive the release.
    if args.pc and not args.stage and (ROOT / ".git").is_file():
        raise RuntimeError("Release from the main checkout, not a worktree (--stage works here)")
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
    if args.resume:
        dest = installed_release()
        raw = (dest / "release.json").read_bytes()
        manifest = json.loads(raw)
        files = manifest["files"]
        release = revision[:12] + "-" + hashlib.sha256(raw).hexdigest()[:12]
        if manifest["revision"] != revision:
            raise RuntimeError("Installed manifest is from another revision")
        if inventory(dest / "apps/server/dist") != files:
            raise RuntimeError("Installed server no longer matches staging")
        verify_mobile(files)
        stage_fleet(hosts, release, helper)
        complete_install(
            hosts,
            dest,
            release,
            helper,
            files,
            checked=checked,
            rollback=args.rollback,
            reason=args.reason,
        )
        return
    if not args.stage:
        # Avoid replacing the local build while any host is recording a game.
        for host in hosts:
            helper_call(host, revision[:12] + "-000000000000", "ready", helper)
    if not args.pc:
        with tempfile.TemporaryDirectory() as tmp:
            archive, release = built_on_github(revision, Path(tmp))
            stage_fleet(hosts, release, helper, archive)
        if args.stage:
            return
        activate_fleet(hosts, release, helper)
        for host in hosts:
            if remote_t3_revision(host) != revision:
                raise RuntimeError(f"{host['name']} does not run this release")
            print(f"{host['name']} runs {release}", flush=True)
        record_release(checked, args.rollback, args.reason)
        return
    if not args.built:
        run("vp.cmd", "run", "build:desktop")
    with tempfile.TemporaryDirectory() as tmp:
        archive, release, files, encoded = pack(revision, Path(tmp))
        stage_fleet(hosts, release, helper, archive)
    if args.stage:
        return
    # The PC goes last, after every server proved the release.
    activate_fleet(hosts, release, helper)
    run("pwsh", "-NoProfile", "-File", ROOT / "scripts/install-custom-t3.ps1", "-Revision", revision)
    dest = installed_release()
    if inventory(dest / "apps/desktop/dist-electron") != inventory(
        ROOT / "apps/desktop/dist-electron"
    ):
        raise RuntimeError("Desktop shell snapshot differs")
    if inventory(dest / "apps/server/dist") != files:
        raise RuntimeError("Installed desktop payload differs from release")
    (dest / "release.json").write_bytes(encoded)
    complete_install(
        hosts,
        dest,
        release,
        helper,
        files,
        checked=checked,
        rollback=args.rollback,
        reason=args.reason,
    )


def complete_install(hosts, dest, release, helper, files, checked=None, rollback=False, reason=""):
    print("Activating verified payload on every host", release, flush=True)
    activate_fleet(hosts, release, helper)
    print("Pinning offline sandbox", flush=True)
    pin_sandbox(dest)
    verify_live(files)
    check_labs(True)
    record_release(checked, rollback, reason)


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
