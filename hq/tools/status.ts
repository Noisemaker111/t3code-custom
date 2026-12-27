// status check: this PC (it reads the PC's T3 store and reaches the servers over ssh)
// status: one compact live report of every machine: load, unsettled threads with their latest progress, and slow commands.
//   hq status            all boxes in the hosts file the settings name, a few KB of plain text
//   hq status <text>     only threads whose title, project or id contains <text>, with the full latest message and threadId
//   --refresh            what `hq refresh` runs behind those answers: look at every machine and keep what it says
// The PC's threads are read now. The servers, the process list and CPU load take seconds, so they are shown as last looked at,
// with their age.
//
// This file is also the probe: it is piped to `bun run - --probe` on each server, so it imports nothing but built-ins.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readlinkSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Thread = { id: string; title: string; project: string; state: string; ageSec: number; said: string; saidOld: boolean; now: string; nowSec: number; unread: number; unreadSec: number; friction?: string };
export type Slow = { age: number; label: string };
export type Box = { env: string; cpu: number; cores: number; load: number | null; ramUsed: number; ramTotal: number; diskFree: number; threads: Thread[]; idle: string[]; slow: Slow[]; errors: string[] };
export type Proc = { pid: number; ppid: number; age: number; name: string; cmd: string; user: string; cwd?: string };

const IDLE_AFTER_SEC = 12 * 3600;
const DONE = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

export const redact = (s: string) =>
  s
    .replace(/((?:password|passwd|secret|token|api[-_]?key|authorization)[\w-]*["']?\s*(?:[=:]|\s(?=["']))\s*["']?)[^\s?"'&;,]+/gi, "$1***")
    .replace(/(--?(?:p|password|rcon-password|token)\s+)(?!\d+\b)[^\s"']+/g, "$1***")
    .replace(/\b(sk-[\w-]{12,}|gh[pousr]_\w{20,}|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+)/g, "***");

export const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…");

/** Long paths are most of a command line: keep the program's and the worktree's names only. */
export function shortPaths(s: string): string {
  return s
    .replace(/(?:[A-Za-z]:|\/[a-z](?=\/))?[\w.~\\/-]*\.t3[\\/]worktrees[\\/]([\w.-]+)[\\/][\w.-]+/g, "$1")
    .replace(/(?<![\w.$}])(?:[A-Za-z]:[\\/]|\/(?!dev\/))(?:[^\s"'\\/:;|]+[\\/]){2,}/g, "");
}

/** A tool call or command as a few words: the `cd` preamble says nothing about progress. */
export function commandLabel(cmd: string): string {
  const preamble = /^(?:(?:(?:cd|Set-Location|export)\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)|\$?\w+=(?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&]*))\s*(?:;|&&)\s*)+/i;
  let s = cmd.replace(/\r/g, "").trim().replace(/\n+/g, " ; ").replace(/\s+/g, " ").replace(preamble, "");
  // A script fed through a heredoc says nothing past its first few words: name the file written or the interpreter.
  const doc = /^([^;|&]*?)<<-?\s*['"]?\w+/.exec(s);
  if (doc) {
    const file = />\s*([^\s<>]+)/.exec(s.slice(0, s.indexOf(" ; ") >>> 0))?.[1];
    s = file ? `writing ${file}` : `${doc[1].trim().split(" ")[0]} script`;
  }
  return shortPaths(redact(s));
}

/** The latest message as one line: the end of it while the turn runs, the opening outcome once it has finished. */
export function progressLine(text: string, running: boolean): string {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*`]|^#+\s*|^\s*[-|>]\s*/g, "").trim())
    .filter((l) => l && !/^[-=|: ]+$/.test(l) && !/:$/.test(l));
  if (!lines.length) return "";
  const line = running ? lines.slice(-2).join(" ") : lines.slice(0, 2).join(" ");
  return redact(line.replace(/\s*[—-]+\s*handoff:.*$/i, "").replace(/\s+/g, " "));
}

export function stateOf(status: string | undefined, asking: boolean, background: number): string {
  if (asking) return "ASK";
  if (!status) return "NEW";
  if (status === "queued") return "QUEUED";
  if (status === "waiting") return "WAIT";
  if (!DONE.has(status)) return "RUN";
  if (background > 0) return "BGJOB";
  return status === "completed" ? "DONE" : status === "failed" ? "FAIL" : "STOPPED";
}

/** A payload field written as T3's index on it is, so that SQLite answers from the index and not from every thread's payload. */
const indexed = (field: string) => `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.${field}') END`;

export function readThreads(db: Database, now = Date.now()): { threads: Thread[]; idle: string[] } {
  const rows = db
    .query(
      `select t.thread_id id, t.title, t.updated_at updated, p.title project,
         json_extract(t.payload_json, '$.pendingBackgroundTasks') tasks
       from orchestration_v2_projection_threads t left join projection_projects p on p.project_id = t.project_id
       where t.thread_id in (select thread_id from orchestration_v2_projection_threads
         where deleted_at is null and archived_at is null
           and ${indexed("settledAt")} is null
           and coalesce(${indexed("settledOverride")}, '') <> 'settled'
           and coalesce(${indexed("lineage.relationshipToParent")}, '') <> 'subagent')
       order by t.updated_at desc`,
    )
    .all() as { id: string; title: string; updated: string; project: string | null; tasks: string | null }[];
  const run = db.query(
    `select run_id, status, requested_at, completed_at from orchestration_v2_projection_runs where thread_id = ?
     order by (status in ('completed','failed','interrupted','cancelled','rolled_back')), (status = 'queued'), ordinal desc limit 1`,
  );
  // Messages sent to a chat that is mid-turn wait, unread, until that turn ends.
  const unreadOf = db.query("select count(*) n, min(requested_at) oldest from orchestration_v2_projection_runs where thread_id = ? and status = 'queued'");
  const ask = db.query("select 1 from orchestration_v2_projection_runtime_requests where thread_id = ? and status not in ('resolved','cancelled') limit 1");
  const said = db.query(
    `select run_id, json_extract(payload_json, '$.text') text from orchestration_v2_projection_messages
     where thread_id = ? and role = 'assistant' order by created_at desc limit 1`,
  );
  const doing = db.query(
    `select type, payload_json p from orchestration_v2_projection_turn_items
     where thread_id = ? and run_id = ? and status in ('pending','running','waiting') and type in ('command_execution','dynamic_tool','subagent')
     order by ordinal desc limit 1`,
  );
  // Bound the read to recent commands in this turn. Never print their arguments or output.
  const recent = db.query(`
    select substr(json_extract(payload_json, '$.input'), 1, 1000) cmd,
           json_extract(payload_json, '$.startedAt') started, json_extract(payload_json, '$.completedAt') ended
    from orchestration_v2_projection_turn_items
    where thread_id = ? and run_id = ? and type = 'command_execution'
    order by ordinal desc limit 32`);
  const provider = db.query("select payload_json p from orchestration_v2_projection_provider_threads where thread_id = ? order by updated_at desc limit 1");

  const threads: Thread[] = [];
  const idle: string[] = [];
  for (const t of rows) {
    const r = run.get(t.id) as { run_id: string; status: string; requested_at: string; completed_at: string | null } | null;
    let jobs: unknown[] = [];
    if (t.tasks != null) jobs = JSON.parse(t.tasks) ?? [];
    else {
      const pt = provider.get(t.id) as { p: string } | null;
      if (pt) jobs = JSON.parse(pt.p).pendingBackgroundTasks ?? [];
    }
    const state = stateOf(r?.status, ask.get(t.id) != null, jobs.length);
    const finished = state === "DONE" || state === "FAIL" || state === "STOPPED" || state === "NEW";
    const since = Date.parse((finished ? (r?.completed_at ?? t.updated) : r?.requested_at) ?? t.updated);
    const ageSec = Math.max(0, Math.round((now - since) / 1000));
    const title = redact(t.title.replace(/\s+/g, " "));
    if (finished && ageSec > IDLE_AFTER_SEC) {
      idle.push(title);
      continue;
    }
    const m = said.get(t.id) as { run_id: string | null; text: string | null } | null;
    const waiting = r && r.status !== "queued" && !finished ? (unreadOf.get(t.id) as { n: number; oldest: string | null }) : null;
    let doingNow = "";
    let nowSec = 0;
    const item = r && !finished ? (doing.get(t.id, r.run_id) as { type: string; p: string } | null) : null;
    if (item) {
      const p = JSON.parse(item.p);
      if (item.type === "command_execution") doingNow = commandLabel(String(p.input ?? ""));
      else {
        const i = p.input ?? {};
        const what = i.description ?? i.file_path ?? i.title ?? i.message ?? i.prompt ?? i.pattern ?? i.command ?? "";
        doingNow = commandLabel(`${String(p.toolName ?? p.title ?? item.type).replace(/^.*[.]|^mcp__.*__/, "")} ${typeof what === "string" ? what : ""}`);
      }
      nowSec = p.startedAt ? Math.max(0, Math.round((now - Date.parse(p.startedAt)) / 1000)) : 0;
    } else if (state === "BGJOB") doingNow = commandLabel(String((jobs[0] as { description?: string })?.description ?? "background job"));
    let friction = "";
    if (r && !finished) {
      const commands = recent.all(t.id, r.run_id) as { cmd: string | null; started: string; ended: string }[];
      let creates = 0, checks = 0, seconds = 0;
      for (const { cmd, started, ended } of commands) {
        if (!cmd || !(Date.parse(started) >= now - 3600000)) continue;
        if (/(?:^|[;&|\n])\s*gh\s+pr\s+create\b/i.test(cmd)) creates++;
        const ms = Date.parse(ended) - Date.parse(started);
        if (ms > 0 && /\b(?:blood (?:test|check|build)|cargo (?:test|check|build)|bun (?:test|\S*score\.ts)|gh pr checks)\b/i.test(cmd)) {
          checks++;
          seconds += ms / 1000;
        }
      }
      friction = [creates >= 2 && `${creates} PR creation commands`, seconds >= 120 && `${checks} check commands totaling ${Math.round(seconds)}s`].filter(Boolean).join(", ");
    }
    threads.push({
      friction,
      id: t.id,
      title,
      project: t.project ?? "?",
      state,
      ageSec,
      said: cut(progressLine(String(m?.text ?? ""), !finished), 900),
      saidOld: !finished && !!m && m.run_id !== r?.run_id,
      now: cut(doingNow, 300),
      nowSec,
      unread: waiting?.n ?? 0,
      unreadSec: waiting?.oldest ? Math.max(0, Math.round((now - Date.parse(waiting.oldest)) / 1000)) : 0,
    });
  }
  return { threads, idle };
}

const AGENT = /--output-format[ =]stream-json|codex(?:\.exe)?["']?\s+(?:app-server|exec)\b|opencode2?(?:\.exe)?["']?\s+(?:serve|acp|run)\b|opencode-pty|\bagy(?:\.exe)?["']?\s+acp\b/i;
const SHELL = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?$/i;

/**
 * Commands workers are waiting on: each shell an agent process started (MCP servers and the agents themselves are not
 * shells), named after the longest-running program under it, plus detached ones still running out of a worktree.
 */
export function slowCommands(procs: Proc[], selfPid = 0, minSec = 30): Slow[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const kids = new Map<number, Proc[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const underAgent = (p: Proc) => {
    const seen = new Set<number>();
    for (let a = byPid.get(p.ppid); a && !seen.has(a.pid); a = byPid.get(a.ppid)) {
      if (AGENT.test(a.cmd)) return true;
      seen.add(a.pid);
    }
    return false;
  };
  const roots = procs.filter((p) => {
    if (p.age < minSec || AGENT.test(p.cmd) || /\bmcp\b|[-_]mcp\b/i.test(p.cmd)) return false;
    const parent = byPid.get(p.ppid);
    if (parent && AGENT.test(parent.cmd)) return SHELL.test(p.name);
    const detached = !parent || parent.pid === 1 || parent.name === "systemd";
    return detached && /\.t3[\\/]worktrees|[\\/]Temp[\\/][^ ]*\.sh\b/i.test(`${p.cmd} ${p.cwd ?? ""}`) && !underAgent(p);
  });
  const out: Slow[] = [];
  for (const root of roots) {
    const tree: Proc[] = [];
    const seen = new Set<number>();
    const walk = (p: Proc) => {
      if (seen.has(p.pid) || AGENT.test(p.cmd)) return;
      seen.add(p.pid);
      tree.push(p);
      for (const k of kids.get(p.pid) ?? []) walk(k);
    };
    walk(root);
    if (tree.some((p) => p.pid === selfPid)) continue;
    const leaf = tree.filter((p) => !SHELL.test(p.name) && !/^conhost/i.test(p.name)).sort((a, b) => b.age - a.age)[0];
    const script = /eval '(.+?)'(?: < \/dev\/null| && pwd)/s.exec(root.cmd)?.[1] ?? (/CC_BASH_CMD|shell-snapshots/.test(root.cmd) ? "shell script (loop or builtin)" : root.cmd);
    // The program's own path (quoted, spaces and all) goes down to its name before the arguments are read.
    const raw = (leaf ? leaf.cmd : script).replace(/^(?:"(?:[^"]*[\\/])?|[^\s"]*[\\/])([^\\/"\s]+?)(?:\.exe)?"?(?=\s|$)/i, "$1");
    out.push({ age: root.age, label: cut(commandLabel(raw), 200) });
  }
  // A fork chain or a detached copy of the same command is one thing to wait on.
  const seen = new Map<string, Slow>();
  for (const s of out.sort((a, b) => b.age - a.age)) {
    const key = s.label.replace(/["'\\]/g, "").slice(0, 40);
    if (!seen.has(key)) seen.set(key, s);
  }
  return [...seen.values()];
}

async function listProcs(): Promise<Proc[]> {
  const read = async (cmd: string[]) => {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(err.slice(0, 200));
    return out;
  };
  if (process.platform === "win32") {
    const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $n=Get-Date; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;ppid=$_.ParentProcessId;age=[int]($n-$_.CreationDate).TotalSeconds;name=$_.Name;cmd="$($_.CommandLine)";user=''} } | ConvertTo-Json -Compress`;
    return JSON.parse(await read(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps]));
  }
  const text = await read(["ps", "-eww", "-o", "pid=,ppid=,etimes=,user:32=,comm:32=,args="]);
  return text.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.{32})\s(.*)$/.exec(l);
    if (!m) return [];
    const proc: Proc = { pid: +m[1], ppid: +m[2], age: +m[3], user: m[4], name: m[5].trim(), cmd: m[6] };
    // A detached job run by relative path only shows it is a worker's by where it runs; another user's cwd is not readable.
    if (proc.ppid === 1) {
      try {
        proc.cwd = readlinkSync(`/proc/${proc.pid}/cwd`);
      } catch {}
    }
    return [proc];
  });
}

function cpuTimes() {
  return os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, total: a.total + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, total: 0 });
}

/** What this machine answers at once: its threads, memory and disk. */
export function quickLook(): Omit<Box, "cpu" | "slow"> {
  const errors: string[] = [];
  const userdata = path.join(os.homedir(), ".t3", "userdata");
  const envFile = path.join(userdata, "environment-id");
  let found = { threads: [] as Thread[], idle: [] as string[] };
  try {
    const db = new Database(path.join(userdata, "statev2.sqlite"), { readonly: true });
    try {
      found = readThreads(db);
    } finally {
      db.close();
    }
  } catch (e) {
    errors.push(`T3 store unreadable: ${(e as Error).message}`);
  }
  let free = os.freemem();
  if (process.platform === "linux") free = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))![1]) * 1024;
  const disk = statfsSync(os.homedir());
  return {
    env: existsSync(envFile) ? readFileSync(envFile, "utf8").trim() : "?",
    cores: os.cpus().length,
    load: process.platform === "win32" ? null : os.loadavg()[0],
    ramUsed: (os.totalmem() - free) / 2 ** 30,
    ramTotal: os.totalmem() / 2 ** 30,
    diskFree: (disk.bavail * disk.bsize) / 2 ** 30,
    ...found,
    errors,
  };
}

export async function probe(): Promise<Box> {
  const quick = quickLook();
  const errors = quick.errors;
  let slow: Slow[] = [];
  try {
    slow = slowCommands(await listProcs(), process.pid);
  } catch (e) {
    errors.push(`process list failed: ${(e as Error).message}`);
  }
  // Sampled after the process list, whose own cost would otherwise count as load.
  const a = cpuTimes();
  await Bun.sleep(500); // watch-run: ok (the CPU sampling window: load is the change in CPU time across it)
  const b = cpuTimes();
  return { ...quick, cpu: Math.round((1 - (b.idle - a.idle) / (b.total - a.total)) * 100), slow };
}

export const age = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 48 * 3600 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`);
const mark = (s: number) => (s >= 300 ? "!!" : s >= 60 ? "!" : "");
const ORDER = ["ASK", "FAIL", "RUN", "BGJOB", "WAIT", "QUEUED", "STOPPED", "DONE", "NEW"];

/** `at`: when the box last answered. `error`: why it did not at the last look. */
export type Result = { name: string; box: Box | null; error: string; at?: number };

export function render(results: Result[], filter = "", now = Date.now()): string {
  const want = filter.toLowerCase();
  const out: string[] = [];
  let matched = 0;
  for (const { name, box, error, at } of results) {
    if (!box) {
      out.push(`## ${name}: nothing known about it: ${error}`);
      continue;
    }
    const seen = at ? ` (${isLocal({ name }) ? "CPU and slow commands" : "all"} as of ${age(Math.max(0, Math.round((now - at) / 1000)))} ago)` : "";
    if (error) out.push(`## ${name}: UNREACHABLE at the last look: ${error}. What follows is what it said before.`);
    out.push(
      `## ${name}${seen}: CPU ${box.cpu < 0 ? "?" : box.cpu}% of ${box.cores}${box.load == null ? "" : ` (load ${box.load.toFixed(1)})`}, RAM ${box.ramUsed.toFixed(0)}/${box.ramTotal.toFixed(0)}G, disk ${box.diskFree.toFixed(0)}G free`,
    );
    for (const e of box.errors) out.push(`  PROBLEM: ${e}`);
    const threads = box.threads
      .filter((t) => !want || `${t.title} ${t.project} ${t.id}`.toLowerCase().includes(want))
      .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.ageSec - b.ageSec);
    matched += threads.length;
    for (const t of threads) {
      const old = t.saidOld ? "(last turn) " : "";
      const doing = t.now ? `now${t.nowSec >= 30 ? ` ${age(t.nowSec)}${mark(t.nowSec)}` : ""}: ` : "";
      const unread = t.unread ? `${t.unread} message${t.unread > 1 ? "s" : ""} sent to it unread for ${age(t.unreadSec)}${t.unreadSec >= 900 ? "!!" : ""}` : "";
      if (t.friction) out.push(`  ! ${t.title} (recent commands this turn): ${t.friction}`);
      if (want) {
        out.push(`${t.state} ${age(t.ageSec)} | ${t.project} | ${t.title}`, `  threadId ${t.id}  environmentId ${box.env}`);
        if (t.said) out.push(`  said: ${old}${t.said}`);
        if (t.now) out.push(`  ${doing}${t.now}`);
        if (unread) out.push(`  ${unread}`);
        continue;
      }
      out.push(`${t.state} ${age(t.ageSec)} ${cut(t.title, 44)} [${t.id.slice(-6)}]`);
      const parts = [t.said && old + cut(t.said, t.now ? 70 : 110), t.now && doing + cut(t.now, 45)].filter(Boolean);
      if (parts.length) out.push(`  ${parts.join(" » ")}`);
      if (unread) out.push(`  ${unread}`);
    }
    if (want) continue;
    if (box.idle.length) out.push(`  +${box.idle.length} unsettled, idle >12h`);
    if (box.slow.length) {
      const count = (n: number) => box.slow.filter((s) => s.age >= n).length;
      out.push(`  slow commands: ${count(30)} ≥30s, ${count(60)} ≥1m, ${count(300)} ≥5m`);
      for (const s of box.slow.slice(0, 3)) out.push(`  ${mark(s.age) || "·"} ${age(s.age)} ${cut(s.label, 60)}`);
    }
  }
  if (want && !matched) out.push(`No unsettled thread matches "${filter}".`);
  return out.join("\n");
}

export type Host = { name: string; hostname?: string; user?: string; ssh?: string; role?: string };

const isLocal = (h: Host) => (h.hostname ?? "").toLowerCase() === os.hostname().toLowerCase() || (process.platform === "win32" && h.name === "pc");
const SEEN = path.join(os.homedir(), ".cache", "hq", "machines.json");

function lastSeen(): Result[] {
  try {
    return JSON.parse(readFileSync(SEEN, "utf8"));
  } catch {
    return [];
  }
}

export function remoteCommand(h: Host): string {
  // The T3 server may run as another account than the ssh login (ssh as an admin, T3 as its own user).
  const run = "bun run - --probe";
  return `cd /tmp && if [ "$(id -un)" = ${h.user} ]; then ${run}; else sudo -n -u ${h.user} -H ${run}; fi`;
}

async function probeRemote(h: Host, source: Uint8Array, timeoutMs: number): Promise<Result> {
  const p = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", h.ssh!, remoteCommand(h)], { stdin: source, stdout: "pipe", stderr: "pipe", windowsHide: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill();
  }, timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (timedOut) return { name: h.name, box: null, error: `no answer in ${timeoutMs / 1000}s` };
  if (code !== 0) return { name: h.name, box: null, error: cut(err.trim().split("\n").pop() || `ssh exit ${code}`, 200) };
  try {
    return { name: h.name, box: JSON.parse(out), error: "" };
  } catch {
    return { name: h.name, box: null, error: `unreadable probe output: ${cut(out, 120)}` };
  }
}

async function main(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("hq status [text]   live machines, unsettled threads and slow commands; text = those threads in detail\nhq status --tools  same as hq tools");
    return 0;
  }
  if (args.includes("--tools")) {
    const tools = await import("./tools.ts");
    console.log(tools.report(args.filter((a) => a !== "--tools").join(" ")));
    return 0;
  }
  const { expandHome, settings } = await import("./settings.ts");
  const named = settings().hosts;
  if (!named) {
    console.error("hq status: no `hosts` file is named in ~/.config/hq/config.json");
    return 1;
  }
  const hostsFile = expandHome(named);
  const hosts = (JSON.parse(readFileSync(hostsFile, "utf8")).hosts as Host[]).filter((h) => h.role !== "runner");
  const before = lastSeen();
  if (args.includes("--refresh")) {
    const source = readFileSync(import.meta.path);
    const results = await Promise.all(
      hosts.map(async (h): Promise<Result> => {
        const r: Result = isLocal(h) ? { name: h.name, box: await probe(), error: "" } : h.ssh ? await probeRemote(h, source, 10_000) : { name: h.name, box: null, error: "no ssh alias in hosts.json" };
        if (r.box) return { ...r, at: Date.now() };
        const old = before.find((b) => b.name === h.name);
        return { ...r, box: old?.box ?? null, at: old?.at };
      }),
    );
    writeFileSync(`${SEEN}.new`, JSON.stringify(results));
    renameSync(`${SEEN}.new`, SEEN);
    for (const r of results) if (r.error) console.error(`${r.name}: ${r.error}`);
    return 0;
  }
  const results = hosts.map((h): Result => {
    const seen = before.find((b) => b.name === h.name) ?? { name: h.name, box: null, error: "not looked at yet; looking now, ask again in 10 s" };
    if (!isLocal(h)) return seen;
    return { name: h.name, box: { cpu: seen.box?.cpu ?? -1, slow: seen.box?.slow ?? [], ...quickLook() }, error: "", at: seen.at };
  });
  console.log(render(results, args.join(" ")));
  return results.every((r) => r.box && !r.error && !r.box.errors.length) ? 0 : 1;
}

if (process.argv.includes("--probe")) console.log(JSON.stringify(await probe()));
else if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
