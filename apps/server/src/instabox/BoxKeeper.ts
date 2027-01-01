/**
 * Stays beside an agent in a box. When T3 is gone, an agent whose commands still run is frozen instead of
 * ended, so that they keep a parent and a reader; `jobs/<unit>` says how each ended. It cannot be ended
 * sooner: Codex has its commands killed when it dies. So it gives up its locks instead, and the chat can
 * be taken up again at once. Python, because Node cannot take over a pipe. `--listening` is for an agent spoken to over a port, whose input says nothing.
 */
export const BOX_KEEPER = String.raw`#!/usr/bin/python3 -IS
import ctypes, fcntl, json, os, re, select, signal, stat, sys, time

UNIT = os.environ.get("T3CODE_BOX_UNIT", "none")
JOBS = os.path.join(os.path.dirname(os.path.realpath(__file__)), "jobs")
RECORD = os.path.join(JOBS, UNIT)
AGENTS = ("claude", "codex", "opencode")
SHELLS = ("bash", "sh", "zsh", "dash", "wall-bash")
LONGEST = 2 * 3600
SYS_PIDFD_GETFD = 438
libc = ctypes.CDLL(None, use_errno=True)


def read(path):
    try:
        with open(path, "rb") as f:
            return f.read().decode(errors="replace")
    except OSError:
        return ""


def stat_of(pid):
    fields = read("/proc/%d/stat" % pid).rpartition(") ")[2].split()
    return fields if len(fields) > 49 else None


def children():
    tree = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            fields = stat_of(int(name))
            if fields:
                tree.setdefault(int(fields[1]), []).append(int(name))
    return tree


def command_of(pid):
    """What a shell was told to run with -c, or how any other process was started."""
    words = read("/proc/%d/cmdline" % pid).split("\0")[:-1]
    flag = next((at for at, word in enumerate(words) if at > 0 and re.fullmatch(r"-[a-z]*c", word)), None)
    shell = flag is not None and any(os.path.basename(word) in SHELLS for word in words[:flag])
    if not shell or flag + 1 >= len(words):
        return " ".join(words)
    text = words[flag + 1]
    # Claude's wrapper: the command is in its eval, with each ' written '"'"'.
    typed = re.search(r"&& eval '(.*)'(?: \\?< /dev/null)? && pwd -P >\| \S+$", text, re.S)
    return typed[1].replace("'\"'\"'", "'") if typed else text


def is_agent(pid):
    words = read("/proc/%d/cmdline" % pid).split("\0")[:2]
    return any(os.path.basename(word).startswith(AGENTS) for word in words)


def is_command(pid):
    """Not a hook or a tool server, which an agent talks to by pipes."""
    if is_agent(pid):
        return False
    try:
        target = os.readlink("/proc/%d/fd/1" % pid)
        source = os.readlink("/proc/%d/fd/0" % pid)
    except OSError:
        return False
    return os.path.isfile(target) or not source.startswith(("pipe:", "socket:"))


def look(agent):
    """The agent's own processes, and the commands it runs."""
    tree, own, jobs = children(), [agent], {}
    todo = [(pid, True) for pid in tree.get(agent, [])]
    while todo:
        pid, direct = todo.pop()
        if not (direct and is_command(pid)):
            own.append(pid)
            todo += [(child, direct and is_agent(pid)) for child in tree.get(pid, [])]
        elif (stat_of(pid) or ["Z"])[0] != "Z":
            jobs[pid] = command_of(pid)
    return own, jobs


def send(pids, name):
    for pid in pids:
        try:
            os.kill(pid, name)
        except OSError:
            pass


def take(pid, fd):
    """A copy of another process's open file, or None."""
    try:
        handle = os.pidfd_open(pid)
    except OSError:
        return None
    got = libc.syscall(SYS_PIDFD_GETFD, handle, fd, 0)
    os.close(handle)
    return got if got >= 0 else None


def terminal_number(fd):
    number = ctypes.c_uint(0)
    return number.value if libc.ioctl(fd, 0x80045430, ctypes.byref(number)) == 0 else None


def reader_of(own, target):
    """The agent's end of a pipe or terminal that a command writes to."""
    for pid in own:
        try:
            names = os.listdir("/proc/%d/fd" % pid)
        except OSError:
            continue
        for name in names:
            try:
                link = os.readlink("/proc/%d/fd/%s" % (pid, name))
                writes = int(re.search(r"flags:\s*(\d+)", read("/proc/%d/fdinfo/%s" % (pid, name)))[1], 8) & 3
            except (OSError, TypeError):
                continue
            if target.startswith("pipe:") and link == target and writes == os.O_RDONLY:
                return take(pid, int(name))
            if target.startswith("/dev/pts/") and link.endswith("ptmx"):
                got = take(pid, int(name))
                if got is not None and terminal_number(got) == int(target[9:]):
                    return got
                if got is not None:
                    os.close(got)
    return None


def locks_of(pid):
    """A process's open files that it has locked: (fd, "FLOCK" or "POSIX", "READ" or "WRITE")."""
    try:
        names = os.listdir("/proc/%d/fdinfo" % pid)
    except OSError:
        return []
    return [(int(name),) + lock for name in names for lock in
            re.findall(r"^lock:\s+\d+: (FLOCK|POSIX)\s+\S+\s+(READ|WRITE)", read("/proc/%d/fdinfo/%s" % (pid, name)), re.M)]


def unlock(pids):
    """Releases whole-file locks, such as the one Codex holds on its conversation."""
    for pid in pids:
        for fd, kind, _ in locks_of(pid):
            got = take(pid, fd) if kind == "FLOCK" else None
            if got is not None:
                fcntl.flock(got, fcntl.LOCK_UN)
                os.close(got)


def write_record(record):
    with open(RECORD + "/new", "w") as f:
        json.dump(record, f)
    os.replace(RECORD + "/new", RECORD + "/jobs.json")


def keep(agent):
    """Freezes the agent and sees its commands through. False when it has none."""
    own, jobs = look(agent)
    if not jobs:
        return False
    os.makedirs(RECORD, mode=0o700, exist_ok=True)
    for attempt in range(200):
        frozen = set()
        while not set(own) <= frozen:  # one may have started another meanwhile
            send(own, signal.SIGSTOP)
            frozen |= set(own)
            own, jobs = look(agent)
        agents = [pid for pid in own if pid == agent or is_agent(pid)]
        # Frozen in the middle of a database write, it would keep every other client out: let it finish.
        if not any(kind == "POSIX" and mode == "WRITE" for pid in agents for _, kind, mode in locks_of(pid)):
            break
        if attempt < 199:
            send(own, signal.SIGCONT)
            time.sleep(0.01)
    # It never runs again: from here it is only killed.
    unlock(agents)
    boot = time.time() - float(read("/proc/uptime").split()[0])
    listed, drains = [], {}
    for pid, command in jobs.items():
        started = int((stat_of(pid) or [0] * 50)[19]) / os.sysconf("SC_CLK_TCK") + boot
        job = {"pid": pid, "command": command, "startedAt": int(started * 1000), "output": None}
        for fd in (1, 2):
            try:
                target = os.readlink("/proc/%d/fd/%d" % (pid, fd))
            except OSError:
                continue
            if target.startswith("/") and os.path.isfile(target):
                job["output"] = job["output"] or target
                continue
            source = None if target in drains else reader_of(own, target)
            if source is None:
                continue
            job["output"] = job["output"] or RECORD + "/%d.log" % pid
            drains[target] = (source, open(job["output"], "ab", buffering=0))
        listed.append(job)
    record = {"unit": UNIT, "keeper": os.getpid(), "jobs": listed}
    write_record(record)
    end = time.monotonic() + LONGEST

    def drain(wait):
        ready = select.select([source for source, _ in drains.values()], [], [], wait)[0]
        for target, (source, log) in list(drains.items()):
            if source in ready:
                try:
                    data = os.read(source, 65536)
                except OSError:  # a terminal whose other side is closed
                    data = b""
                log.write(data) if data else drains.pop(target)
        return bool(ready)

    while any("endedAt" not in job for job in listed):
        if drain(0.5):
            time.sleep(0.02)
        late = time.monotonic() > end
        for job in listed:
            if "endedAt" in job:
                continue
            fields = stat_of(job["pid"])
            if late and fields and fields[0] != "Z":
                send([job["pid"]], signal.SIGKILL)
            if fields is None or fields[0] == "Z":
                # Nobody collects it while its parent is frozen, so how it ended can still be read.
                for _ in range(100):  # what it wrote last
                    if not drain(0):
                        break
                status = int(fields[49]) if fields else None
                job["code"] = None if status is None else (status >> 8) & 255 if status & 127 == 0 else 128 + (status & 127)
                job["endedAt"] = int(time.time() * 1000)
                write_record(record)
    send(own, signal.SIGKILL)
    return True


class Gone(Exception):
    """The connection ended: noticed here, or told by the next one when nothing here shows it."""


def gone(*_):
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    raise Gone


def relay(ended, parent, mine):
    """Passes what T3 says on to the agent. Returns when the agent ended."""
    events = select.poll()
    events.register(ended, select.POLLIN)
    if mine is not None:
        events.register(0, select.POLLIN)
    try:
        events.register(os.pidfd_open(parent), select.POLLIN)
    except OSError:
        gone()
    while True:
        ready = {fd for fd, _ in events.poll()}
        if ended in ready:
            return
        data = b""
        if 0 in ready:
            try:
                data = os.read(0, 65536)
            except OSError:
                pass
        if not data:
            gone()
        try:
            while data:
                data = data[os.write(mine, data):]
        except OSError:
            pass  # it closed its input; its end follows


def main():
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    parent = os.getppid()
    listening = sys.argv[1] == "--listening"
    argv = sys.argv[2 if listening else 1:]
    if listening:
        theirs, mine = os.open("/dev/null", os.O_RDONLY), None
    else:
        theirs, mine = os.pipe()
    try:
        agent = os.posix_spawnp(argv[0], argv, os.environ,
                                file_actions=[(os.POSIX_SPAWN_DUP2, theirs, 0)],
                                setsigdef=[signal.SIGHUP, signal.SIGPIPE])
    except OSError as error:
        sys.stderr.write("%s: %s\n" % (argv[0], error.strerror))
        return 127
    os.close(theirs)
    try:
        signal.signal(signal.SIGHUP, gone)
        relay(os.pidfd_open(agent), parent, mine)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
    except Gone:
        if not keep(agent):
            if listening:
                send([agent], signal.SIGTERM)
            else:
                os.close(mine)
    code = os.waitstatus_to_exitcode(os.waitpid(agent, 0)[1])
    return code if code >= 0 else 128 - code


sys.exit(main())
`;
