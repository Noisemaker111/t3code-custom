"""Remote half of t3_release.py. Runs on every fleet host as that host's T3 service account."""

import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

home = Path.home()
name, action = sys.argv[1:]
os.environ.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
if not re.fullmatch(r"[0-9a-f]{12}-[0-9a-f]{12}", name) or action not in (
    "stage",
    "ready",
    "activate",
    "rollback",
    "deps",
):
    raise ValueError("Invalid release")
root = home / ".local/share/custom-t3"
dest = root / name
archive = home / ".cache" / (name + ".tar.gz")
launcher = home / ".local/bin/t3"
node = shutil.which("node")
if not node:
    raise RuntimeError("Node unavailable")
live = "http://127.0.0.1:3773"
deps_archive = home / ".cache" / (name + ".deps.tar.gz")
PARTS = ("node_modules", "resource-monitor", "lib")
units = home / ".config/systemd/user"
# The one service definition of every host. `%h` is the account's home.
UNIT = """[Unit]
Description=T3 Code Server
After=network-online.target

[Service]
Type=simple
# Turns wait on the server, so it goes ahead of builds on a loaded box.
CPUWeight=900
WorkingDirectory=%h/Projects
Environment=PATH=%h/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=%h
Environment=T3CODE_HOME=%h/.t3
Environment=TOOL_OUTPUT_MASK_OFF=1
ExecStart=%h/.local/bin/t3 serve --host 127.0.0.1 --port 3773 --base-dir %h/.t3
Restart=always
RestartSec=5
# Only the server is told to stop. Its rsync, git and ssh end with the save they are in; told too, they
# would cut it, and the server would still note the chat's turn as failed.
KillMode=mixed
# A box being made holds the old server open for minutes; every chat waits meanwhile.
TimeoutStopSec=25

[Install]
WantedBy=default.target
"""
# Hand-made units this layout replaces.
LEGACY_UNITS = ("t3-worker.service",)


def fetch(origin, path):
    with urllib.request.urlopen(origin + path, timeout=4) as response:
        return response.read()


def metadata(origin):
    return json.loads(fetch(origin, "/.well-known/t3/environment"))


def installed():
    """False only on a host that never had a T3 service."""
    return any((units / u).exists() for u in ("t3.service", *LEGACY_UNITS))


def current():
    return metadata(live) if installed() else None


def check(origin, reference, process=None):
    subprocess.run(
        [
            "watch-run",
            "wait",
            "--http",
            origin + "/.well-known/t3/environment",
            "--timeout",
            "60s",
        ],
        check=True,
    )
    if process and process.poll() is not None:
        raise RuntimeError("Staged service exited")
    info = metadata(origin)
    if reference:
        if info["orchestrationProtocolVersion"] != reference["orchestrationProtocolVersion"]:
            raise RuntimeError("Incompatible orchestrationProtocolVersion")
        if info["databaseMigration"] < reference["databaseMigration"]:
            raise RuntimeError(
                f"Incompatible databaseMigration ({reference['databaseMigration']} -> {info['databaseMigration']})"
            )
    if reference and origin == live and info["environmentId"] != reference["environmentId"]:
        raise RuntimeError("Environment identity changed")
    if fetch(origin, "/") != (dest / "client/index.html").read_bytes():
        raise RuntimeError("Served web entry differs from staged release")
    print("Verified web and backend", name, info["serverVersion"], flush=True)


def verify():
    raw = (dest / "release.json").read_bytes()
    manifest = json.loads(raw)
    if name != manifest["revision"][:12] + "-" + hashlib.sha256(raw).hexdigest()[:12]:
        raise RuntimeError("Wrong release")
    for path, digest in manifest["files"].items():
        if hashlib.sha256((dest / path).read_bytes()).hexdigest() != digest:
            raise RuntimeError("Changed file: " + path)
    for dep, version in manifest["dependencies"].items():
        if (
            json.loads((dest / "node_modules" / dep / "package.json").read_text())[
                "version"
            ]
            != version
        ):
            raise RuntimeError("Linux dependency mismatch: " + dep)


def stage():
    root.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            work = Path(tmp)
            with tarfile.open(archive) as tar:
                tar.extractall(work, filter="data")
            # Reuse verified native Linux packages, never Windows binaries: an earlier
            # release or runtime on this host, else the ones the first host sent.
            deps = json.loads((work / "release.json").read_bytes())["dependencies"]

            def matches(path):
                return all((path / part).is_dir() for part in PARTS) and all(
                    (path / "node_modules" / k / "package.json").exists()
                    and json.loads(
                        (path / "node_modules" / k / "package.json").read_text()
                    )["version"]
                    == v
                    for k, v in deps.items()
                )

            versions = sorted(
                (
                    p
                    for base_dir in (root, home / ".t3/runtime/versions")
                    if base_dir.is_dir()
                    for p in base_dir.iterdir()
                    if p != work
                ),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
            base = next((v for v in versions if matches(v)), None)
            if base:
                for part in PARTS:
                    shutil.copytree(base / part, work / part, symlinks=True)
            elif deps_archive.is_file():
                with tarfile.open(deps_archive) as tar:
                    tar.extractall(work, filter="tar")
            else:
                print("No matching Linux runtime dependencies", flush=True)
                sys.exit(3)
            work.rename(dest)
    verify()
    archive.unlink(missing_ok=True)
    deps_archive.unlink(missing_ok=True)
    reference = current()
    (home / "Projects").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        proc = subprocess.Popen(
            [
                node,
                dest / "bin.mjs",
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--base-dir",
                tmp,
            ],
            cwd=home / "Projects",
            # Its data folder is thrown away, so boxes it made would be forgotten.
            env={**os.environ, "T3CODE_INSTABOX": "0"},
            stdout=subprocess.DEVNULL,
        )
        try:
            check("http://127.0.0.1:" + str(port), reference, proc)
        finally:
            proc.terminate()
            proc.wait(timeout=20)
    try_box()


def live_box_settings():
    """What the running service was told about boxes, such as the spend allowed past the plan."""
    pid = main_pid()
    if not pid:
        return {}
    entries = Path("/proc", pid, "environ").read_bytes().decode().split(chr(0))
    told = dict(entry.split("=", 1) for entry in entries if "=" in entry)
    return {k: v for k, v in told.items() if k.startswith(("T3CODE_INSTABOX", "INSTABOX_"))}


def try_box():
    """Every chat needs a box, so a build that cannot give one never gets switched on. The trial deletes its box
    itself, also when it is told to stop; one it could not delete is named, and the next trial tries again."""
    folder = root / "trials"
    folder.mkdir(exist_ok=True)
    trial = subprocess.Popen(
        [node, dest / "bin.mjs", "__try-box", "--live", home / ".t3/userdata", "--folder", folder],
        cwd=home,
        env={**os.environ, **live_box_settings()},
    )
    try:
        code = trial.wait(timeout=300)
    except BaseException:
        trial.terminate()
        trial.wait(timeout=90)
        raise
    if code != 0:
        raise RuntimeError("This build did not pass its trial on a real InstaBox; nothing was switched")


POSTPONED = 4
GAME_ARGS = re.compile(r"minecraft|fabric|forge|quilt|paper|nogui|knot", re.I)


def games():
    """Real games this account runs. A restart would cut the agent recording them."""
    found = []
    for proc in Path("/proc").iterdir():
        try:
            if not proc.name.isdigit() or proc.stat().st_uid != os.getuid():
                continue
            argv = (proc / "cmdline").read_bytes().decode(errors="replace").split(chr(0))
        except OSError:
            continue
        exe = argv[0].rsplit("/", 1)[-1]
        if exe.startswith("ShooterGame") or (
            exe == "java" and GAME_ARGS.search(" ".join(argv[1:]))
        ):
            found.append(f"{exe} (pid {proc.name})")
    return found


def require_no_game():
    """Agents' turns continue after a restart; a game being recorded does not."""
    deadline = time.monotonic() + 90
    while found := games():
        if time.monotonic() > deadline:
            print("Postponed: a game is running here: " + ", ".join(found), flush=True)
            sys.exit(POSTPONED)
        time.sleep(2)


def ready():
    """A host already on this revision will not restart, so its games do not matter."""
    if not (installed() and f"/custom-t3/{name[:12]}-" in service_command()):
        require_no_game()


def rows(query, *params):
    db = sqlite3.connect(
        (home / ".t3/userdata/statev2.sqlite").as_uri() + "?mode=ro", uri=True, timeout=10
    )
    try:
        return db.execute(query, params).fetchall()
    finally:
        db.close()


def working():
    """Top-level turns under way: {run id: thread title}."""
    return dict(
        rows(
            "select r.run_id, t.title from orchestration_v2_projection_runs r"
            " join orchestration_v2_projection_threads t using (thread_id)"
            " where r.status in ('running','starting')"
            " and coalesce(json_extract(t.payload_json,'$.lineage.relationshipToParent'),'')"
            " != 'subagent'"
        )
    )


def came_back(run, since):
    """How a turn the restart cut goes on: "yes" once its agent has said or done something, or it is over;
    "failed" when its new turn failed; "started" while neither is known; "no" when nothing runs.
    A cut turn still reads "running" until the new server has looked at it, hence `since`."""
    found = rows(
        "select run_id, status from orchestration_v2_projection_runs where"
        " (run_id = ? and (status = 'completed'"
        " or (status in ('running','failed') and json_extract(payload_json,'$.startedAt') > ?)))"
        " or (json_extract(payload_json,'$.restartContinuationOfRunId') = ?"
        " and status in ('running','waiting','completed','failed'))"
        " order by requested_at desc limit 1",
        run,
        since,
        run,
    )
    if not found:
        return "no"
    new, status = found[0]
    if status in ("failed", "completed"):
        return "failed" if status == "failed" else "yes"
    # A turn reads "running" before its box is even connected, so only its agent's own work counts.
    spoke = rows(
        "select 1 from orchestration_v2_projection_turn_items where run_id = ? and updated_at > ?"
        " and type not in ('user_message','notification','system_notice','error','checkpoint') limit 1",
        new,
        since,
    )
    return "yes" if spoke else "started"


def require_resumed(cut, since):
    """Waits until the agents of the turns the restart cut are at work again. The release is at fault and goes back
    when two or more fail, or when most do not start; one that does not is named, since going back would cut
    every other turn a second time."""
    states = dict.fromkeys(cut, "no")
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        states = {run: came_back(run, since) for run in cut}
        failed = [cut[run] for run, state in states.items() if state == "failed"]
        if len(failed) > 1:
            raise RuntimeError("Failed after the restart: " + "; ".join(failed))
        if all(state in ("yes", "failed") for state in states.values()):
            break
        time.sleep(1)
    left = [cut[run] for run, state in states.items() if state in ("no", "failed")]
    print(f"{len(cut) - len(left)} of {len(cut)} threads resumed", flush=True)
    if left:
        said = "Did not resume, send them a message: " + "; ".join(left)
        if len(left) * 2 > len(cut):
            raise RuntimeError(said)
        print(said, flush=True)


def systemctl(*args):
    return subprocess.run(["systemctl", "--user", *args], check=True)


def main_pid():
    pid = subprocess.run(
        ["systemctl", "--user", "show", "t3", "-p", "MainPID", "--value"],
        capture_output=True,
        text=True,
    ).stdout.strip()
    return "" if pid == "0" else pid


def service_command():
    pid = main_pid()
    return Path("/proc", pid, "cmdline").read_text() if pid else ""


def running_from_here():
    return str(dest / "bin.mjs") in service_command().split(chr(0))


def write_launcher(data):
    temp = launcher.with_name("t3." + name)
    temp.write_bytes(data)
    temp.chmod(0o755)
    os.replace(temp, launcher)


def activate():
    verify()
    reference = current()
    fresh = not installed()
    legacy = [u for u in LEGACY_UNITS if (units / u).exists()]
    if (
        not legacy
        and not fresh
        and (dest / "bin.mjs").as_posix() in launcher.read_text().split('"')
        and running_from_here()
    ):
        check(live, reference)
        return
    if not fresh:
        require_no_game()
    if not fresh and (launcher.is_symlink() or not launcher.read_bytes().startswith(b"#!")):
        raise RuntimeError("Unrecognized service launcher")
    old = None if fresh else launcher.read_bytes()
    backup = dest / "previous-launcher"
    if fresh:
        backup.unlink(missing_ok=True)
        launcher.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["loginctl", "enable-linger"], check=True)
    elif str(dest).encode() not in old:
        backup.write_bytes(old)
    state_db = home / ".t3/userdata/statev2.sqlite"
    db_backup = dest / "statev2.pre-upgrade.sqlite"
    if not fresh and state_db.exists() and not db_backup.exists():
        with sqlite3.connect(state_db) as src, sqlite3.connect(db_backup) as dst:
            src.backup(dst)
    units.mkdir(parents=True, exist_ok=True)
    (units / "t3.service").write_text(UNIT)
    systemctl("daemon-reload")
    cut = {} if fresh else working()
    since = datetime.now(timezone.utc).isoformat()
    try:
        write_launcher(f'#!/bin/sh\nexec "{node}" "{dest}/bin.mjs" "$@"\n'.encode())
        for unit in legacy:
            systemctl("disable", "--now", unit)
        systemctl("enable", "t3")
        systemctl("restart", "t3")
        check(live, reference)
        require_resumed(cut, since)
    except BaseException:
        if fresh:
            remove_service()
            raise
        write_launcher(old)
        if legacy:
            systemctl("disable", "--now", "t3")
            for unit in legacy:
                systemctl("enable", "--now", unit)
        else:
            systemctl("restart", "t3")
        raise
    for unit in legacy:
        (units / unit).unlink()
    systemctl("daemon-reload")
    prune()


def prune():
    """Keep this release and the one it replaced, which a rollback goes back to."""
    backup = dest / "previous-launcher"
    before = backup.read_text() if backup.exists() else ""
    for release in root.iterdir():
        if (release / "release.json").is_file() and release != dest and f"/{release.name}/" not in before:
            shutil.rmtree(release)
            print("Removed old release", release.name, flush=True)


def remove_service():
    systemctl("disable", "--now", "t3")
    (units / "t3.service").unlink()
    launcher.unlink(missing_ok=True)
    systemctl("daemon-reload")


def rollback():
    """Back to what ran before this release, when another host could not take it."""
    reference = metadata(live)
    require_no_game()
    if not (dest / "previous-launcher").exists():
        remove_service()
        return
    write_launcher((dest / "previous-launcher").read_bytes())
    systemctl("restart", "t3")
    subprocess.run(
        ["watch-run", "wait", "--http", live + "/.well-known/t3/environment", "--timeout", "60s"],
        check=True,
    )
    if metadata(live)["environmentId"] != reference["environmentId"]:
        raise RuntimeError("Environment identity changed")


def send_deps():
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz", compresslevel=2) as tar:
        for part in PARTS:
            tar.add(dest / part, arcname=part)


{"ready": ready, "stage": stage, "activate": activate, "rollback": rollback, "deps": send_deps}[action]()
