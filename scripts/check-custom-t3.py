"""Exercise an installed Windows T3 release without using the interactive desktop.

Run python scripts/check-custom-t3.py <release directory> after installing.
"""

import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading


def check(release, supervisor):
    user = ctypes.windll.user32
    user.GetThreadDesktop.restype = ctypes.c_void_p
    desktop = ctypes.c_void_p(user.GetThreadDesktop(ctypes.windll.kernel32.GetCurrentThreadId()))
    name = ctypes.create_unicode_buffer(256)
    needed = ctypes.c_ulong()
    if not user.GetUserObjectInformationW(desktop, 2, name, ctypes.sizeof(name), ctypes.byref(needed)):
        raise ctypes.WinError()
    if not name.value.startswith("Compute-"):
        raise RuntimeError("Refusing to launch Electron on an interactive desktop")

    profile = Path(tempfile.mkdtemp(prefix="t3-guard-check-"))
    print("Isolated startup log and telemetry in", profile, flush=True)
    (profile / "Roaming").mkdir()
    env = os.environ.copy()
    for key in ["ELECTRON_RUN_AS_NODE", "VITE_DEV_SERVER_URL", "T3_HOME"]:
        env.pop(key, None)
    env.update(
        APPDATA=str(profile / "Roaming"),
        T3CODE_HOME=str(profile),
        T3_COMPUTE_GUARD="1",
        T3_COMPUTE_GUARD_DIR=str(profile / "guard"),
        T3_COMPUTE_GUARD_EXE=str(supervisor),
    )
    pointer = release / "runtime.txt"
    runtime = Path(pointer.read_text(encoding="utf-8-sig").strip()) if pointer.exists() else release / "runtime"
    process = subprocess.Popen(
        [runtime / "electron.exe", "dist-electron/main.cjs", "--user-data-dir=" + str(profile / "chrome")],
        cwd=release / "apps/desktop",
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    timer = threading.Timer(45, process.terminate)
    timer.start()
    try:
        with (profile / "startup.log").open("wb") as log:
            for line in process.stdout:
                log.write(line)
                if b"backend ready" in line:
                    break
            else:
                raise RuntimeError("Backend never became ready")
        telemetry = profile / "guard/telemetry.jsonl"
        events = [json.loads(line) for line in telemetry.read_text().splitlines()]
        root = next(event["rootPid"] for event in events if event["type"] == "started")
        print("T3 backend ready under Compute, PID", root, flush=True)
    finally:
        timer.cancel()
        if process.poll() is None:
            process.terminate()
        process.wait()


if __name__ == "__main__":
    if len(sys.argv) == 2:
        supervisor = Path.home() / "Projects/compute/tools/compute-pool/win-supervise.exe"
        subprocess.run(
            [supervisor, "run", "--timeout", "65", "--", sys.executable, Path(__file__).resolve(),
             Path(sys.argv[1]).resolve(), supervisor],
            creationflags=subprocess.CREATE_NO_WINDOW,
            check=True,
        )
    else:
        release, supervisor = map(Path, sys.argv[1:])
        check(release, supervisor)

