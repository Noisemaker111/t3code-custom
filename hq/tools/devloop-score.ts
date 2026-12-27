// devloop-score: is the dev loop itself working right now? Prints the same one-line JSON a product scorer prints, so
// `hq status` shows tooling fixes beside the game scores and "fixed" is never somebody's word. Reads only local facts
// (T3's store, the rules agents are handed) and GitHub's record of each pull request's checks, in about two seconds.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expandHome, settings } from "./settings.ts";

type Feature = { id: string; family: string; pass: boolean; detail: string };
const home = homedir();
const config = settings().devloop;
if (!config) throw new Error("no `devloop` section in ~/.config/hq/config.json");
const features: Feature[] = [];
const add = (id: string, pass: boolean, detail: string) => features.push({ id, family: id.split(".")[0], pass, detail });
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
/** The end of a file that only grows (a history, a trace), without reading the rest of it. */
const tail = (p: string, bytes: number) => {
  try {
    const size = statSync(p).size, n = Math.min(size, bytes), buf = Buffer.alloc(n), fd = openSync(p, "r");
    try { readSync(fd, buf, 0, n, size - n); } finally { closeSync(fd); }
    return buf.toString("utf8");
  } catch { return ""; }
};
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

// Landings: each pull request's checks from GitHub (a public repo's start on the branch push, not on the pull request), and the older ledger for repos that have not moved to them.
type Run = { at: string; repo: string; verdict: string; ms: number; door?: boolean };
const runs: Run[] = read(path.join(home, ".door", "times.jsonl")).split("\n").filter(Boolean).slice(-400)
  .map((l) => { try { return { ...(JSON.parse(l) as Run), door: true }; } catch { return null; } }).filter((r): r is Run => !!r && typeof r.ms === "number");
const repos = config.repos.map((r) => r.repo);
const onGitHub: Record<string, [string, string]> = Object.fromEntries(config.repos.map((r) => [r.repo, [r.github ?? r.repo, r.workflow ?? "checks.yml"]]));
const trunkPush = config.trunks.map((t) => `.head_branch!="${t}"`).join(" and ");
await Promise.all(repos.map(async (repo) => {
  const [name, file] = onGitHub[repo]!;
  const p = Bun.spawn(["gh", "api", `repos/${config.owner}/${name}/actions/workflows/${file}/runs?status=completed&per_page=30`, "--jq", `[.workflow_runs[]|select((.event|startswith("pull_request")) or (.event=="push" and ${trunkPush}))|{at:.updated_at,start:.run_started_at,ok:(.conclusion=="success"),cancelled:(.conclusion=="cancelled")}]`], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  const out = await new Response(p.stdout).text();
  try {
    for (const r of JSON.parse(out) as { at: string; start: string; ok: boolean; cancelled: boolean }[]) {
      const ms = Date.parse(r.at) - Date.parse(r.start);
      // A newer push cancels the older run. One cancelled at the five-minute limit is a check that ran out of time.
      if (!r.cancelled || ms >= 295_000) runs.push({ at: r.at, repo, verdict: r.ok ? "landed" : "red", ms });
    }
  } catch {}
}));
runs.sort((a, b) => a.at.localeCompare(b.at));
// Measure across all real attempts (not successes only) so slow failures and timeouts cannot hide behind a passing
// success-only median.
const attempts = runs.filter((r) => !/^plan\b/i.test(r.verdict));
const recent = attempts.slice(-60);
const last = attempts.slice(-30);
const lastLanded = last.filter((r) => r.verdict.startsWith("landed"));
const ark = attempts.filter((r) => r.repo === "OpenARK").slice(-15);
const arkLanded = ark.filter((r) => r.verdict.startsWith("landed"));
const wasted = recent.filter((r) => !r.verdict.startsWith("landed") && !r.verdict.startsWith("passed")).length;
const lastMed = median(last.map((r) => r.ms));
const lastLandedMed = median(lastLanded.map((r) => r.ms));
const lastMax = Math.max(0, ...last.map((r) => r.ms));
const slowest = last.find((r) => r.ms === lastMax);
const arkMed = median(ark.map((r) => r.ms));
const arkLandedMed = median(arkLanded.map((r) => r.ms));
add("landing.typical-under-60s", last.length > 0 && lastMed < 60_000, `median of last ${last.length} attempts: ${secs(lastMed)} (landed-only: ${secs(lastLandedMed)})`);
add("landing.none-over-2-min", last.length > 0 && lastMax < 120_000, `slowest of last ${last.length} attempts: ${secs(lastMax)} (${slowest?.repo ?? "none"}, ${slowest?.door ? "this machine's door" : "GitHub"}, ${slowest?.at ?? ""})`);
add("landing.openark-typical-under-60s", ark.length > 0 && arkMed < 60_000, `median of last ${ark.length} OpenARK attempts: ${secs(arkMed)} (landed-only: ${secs(arkLandedMed)})`);
add("landing.wasted-runs-under-a-quarter", recent.length > 0 && wasted * 4 < recent.length, `${wasted} of last ${recent.length} runs did not land`);
// One finished piece of work is one pull request. A worker that opens one per fix stops after each, and every one costs a
// run of the checks, a turn of the queue and a wake-up: counted here by how many merged in a day and how small they were.
const day = new Date(Date.now() - 24 * 3600_000).toISOString();
const merged = (await Promise.all(config.wholePieces.map(async (repo) => {
  const p = Bun.spawn(["gh", "pr", "list", "-R", `${config.owner}/${repo}`, "--state", "merged", "--limit", "200", "--json", "mergedAt,additions,deletions"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  try { return (JSON.parse(await new Response(p.stdout).text()) as { mergedAt: string; additions: number; deletions: number }[]).filter((r) => r.mergedAt >= day).map((r) => ({ repo, lines: r.additions + r.deletions })); } catch { return []; }
}))).flat();
const small = merged.filter((r) => r.lines < 40).length;
const perRepo = config.wholePieces.map((r) => `${r} ${merged.filter((m) => m.repo === r).length}`).join(", ");
add("landing.pull-requests-are-whole-pieces", merged.length > 0 && small * 4 <= merged.length, `${merged.length} pull requests merged in 24 h (${perRepo}), median ${median(merged.map((r) => r.lines))} changed lines, ${small} under 40 lines`);
// PLAN.md 11: every check runs inside the landing. Each repo's door.json lists what it still runs after landing.
// Trunk's own copy: a checkout on this machine may be old or on some branch.
const later = await Promise.all(repos.map(async (r) => {
  const p = Bun.spawn(["gh", "api", `repos/${config.owner}/${onGitHub[r]![0]}/contents/door.json`, "-H", "Accept: application/vnd.github.raw"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  try { return (JSON.parse(await new Response(p.stdout).text()).after ?? []).length as number; } catch { return 0; }
}));
const laterTotal = later.reduce((a, b) => a + b, 0);
add("landing.nothing-runs-after-landing", laterTotal === 0, `${laterTotal} checks in ${later.filter((n) => n > 0).length} repos run after the landing and report back later`);

// Commands the PC shell killed at its five-minute limit, from the shell's own history. Each one is a job with no way
// to finish: the worker restarts it and the chat fills with retries.
const cutoff = Date.now() - 2 * 3600_000;
const killed = tail(path.join(home, ".compute-fleet", "cmd-history.jsonl"), 4_000_000).split("\n")
  .map((l) => { try { return JSON.parse(l) as { ts: string; exit: number; wallMs: number; cmd?: string; repo?: string }; } catch { return null; } })
  .filter((r): r is NonNullable<typeof r> => !!r && r.exit === 124 && r.wallMs >= 295_000 && Date.parse(r.ts) >= cutoff);
// Named, so that whoever reads the miss knows whose command to make fast.
const killedNames = [...new Set(killed.map((r) => `${path.basename((r.repo ?? "").replace(/\\/g, "/")) || "no repo"}: ${(r.cmd ?? "").replace(/\s+/g, " ").trim().slice(0, 90)}`))].slice(-3);
add("waits.none-killed-at-the-limit", killed.length === 0, `${killed.length} commands in 2 h were killed at the five-minute limit${killedNames.length ? ` (${killedNames.join("; ")})` : ""}`);

// T3 itself: Jon's screen freezes while the server is stuck writing an event to its database. The server traces every
// such write, so the last ten minutes say whether the freezes are back. Measured 2026-12-25 against a probe that asked
// the server a trivial question five times a second: a build ten hours old was stuck 55 s of every 4 minutes (worst
// wait 6 s) and logged 9 slow writes a minute; restarted on a new build it was stuck 0 s and logged none.
const traceDir = path.join(home, ".t3", "userdata", "logs");
const tenMinAgo = (Date.now() - 600_000) * 1e6;
let slowWrites = 0, worstMs = 0;
for (const f of ["server.trace.ndjson", "server.trace.ndjson.1", "server.trace.ndjson.2", "server.trace.ndjson.3"]) {
  for (const line of tail(path.join(traceDir, f), 12_000_000).split("\n")) {
    if (!line.includes('"name":"orchestrationV2.EventSink.write"')) continue;
    try {
      const r = JSON.parse(line) as { durationMs: number; endTimeUnixNano: string };
      if (r.durationMs >= 1000 && Number(r.endTimeUnixNano) >= tenMinAgo) { slowWrites++; worstMs = Math.max(worstMs, r.durationMs); }
    } catch {}
  }
}
add("t3.no-freezes", slowWrites === 0, `${slowWrites} writes inside T3 took over a second in the last 10 min (worst ${(worstMs / 1000).toFixed(1)} s); each one freezes the screen`);

// HQ's wake-ups and the settings of new workers, from T3's own store over the last two hours.
// Every query below is read-only, bounded with LIMIT, and uses an index (verified by EXPLAIN QUERY PLAN) so it never
// scans across all conversations in T3's live database.
const since = new Date(Date.now() - 2 * 3600_000).toISOString();
const cmdIdentity = (payloadJson: string): string => {
  try {
    const d = JSON.parse(payloadJson) as { input?: unknown; command?: unknown };
    const raw = String(typeof d.input === "string" ? d.input : (d.input as { command?: string } | undefined)?.command ?? d.command ?? "");
    return raw.replace(/\s+/g, " ").trim().replace(/^(?:\$env:\w+=[^;]+;\s*)+/, "").slice(0, 60) || "unknown";
  } catch { return "unknown"; }
};
const isAutomatedNotice = (payloadJson: string): boolean => {
  try {
    const d = JSON.parse(payloadJson) as { text?: unknown; input?: { text?: unknown } };
    const s = String(d.text ?? d.input?.text ?? "").trim();
    return /^(\[HQ auto-continue\]|\[T3 Code: system notice|Needs HQ\b|Finished, in their own words\b|The thread you launched\b)/i.test(s);
  } catch { return false; }
};
try {
  const db = new Database(path.join(home, ".t3", "userdata", "statev2.sqlite"), { readonly: true });
  db.exec("PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;");
  const hqProj = db.query("select project_id as id from projection_projects where title = 'HQ' and deleted_at is null limit 1").get() as { id: string } | null;
  const hqThreads = hqProj
    ? (db.query("select thread_id as id from orchestration_v2_projection_threads where project_id = ? and deleted_at is null and archived_at is null order by updated_at desc limit 5").all(hqProj.id) as { id: string }[])
    : [];
  const text = (m: { p: string }) => { try { return String(JSON.parse(m.p).text ?? ""); } catch { return ""; } };
  let totalIncoming = 0, launchRepeats = 0, digestRepeats = 0, empty = 0;
  const seenNeeds = new Set<string>();
  const digestSizes: number[] = [];
  const sent: string[] = [];
  for (const t of hqThreads) {
    const msgs = db.query("select role, created_at as at, payload_json as p from orchestration_v2_projection_messages where thread_id = ? and created_at >= ? order by created_at desc limit 300").all(t.id, since) as { role: string; at: string; p: string }[];
    for (const m of msgs) {
      const body = text(m);
      if (m.role === "user") {
        totalIncoming++;
        if (body.startsWith("The thread you launched")) launchRepeats++;
        if (body.startsWith("Needs HQ")) digestSizes.push(body.length);
        if (/\bNeeds HQ\b/.test(body)) {
          const section = body.split(/\n\n(?:Finished,|Carried on|Scores:)/)[0];
          for (const line of section.split("\n")) {
            if (!line.startsWith("- ")) continue;
            const link = line.match(/t3-thread:\/\/[^\s)]+/)?.[0] ?? "";
            const norm = line.replace(/\([^)]*\)/g, "").replace(/\b\d+\b/g, "#").replace(/\s+/g, " ").trim().slice(0, 60);
            const key = `${t.id}|${link}|${norm}`;
            if (seenNeeds.has(key)) digestRepeats++;
            else seenNeeds.add(key);
          }
        }
      } else if (/nothing changed for you|^duplicate|^trailing/i.test(body.trim())) {
        empty++;
      }
    }
    const items = db.query("select type, updated_at as at, payload_json as p from orchestration_v2_projection_turn_items where thread_id = ? order by ordinal desc limit 250").all(t.id) as { type: string; at: string; p: string }[];
    for (const r of items) {
      if (r.type !== "dynamic_tool" || r.at < since) continue;
      try {
        const d = JSON.parse(r.p);
        if (/thread_send/.test(String(d.toolName))) sent.push(String(d.input?.message ?? ""));
      } catch {}
    }
  }
  add("wakeups.no-repeat-notices", digestRepeats === 0 && launchRepeats * 10 <= totalIncoming, `${launchRepeats} "thread ended" notices and ${digestRepeats} repeated Needs-HQ items across ${totalIncoming} wake-ups in 2 h`);
  add("wakeups.digests-short", median(digestSizes) <= 700, `${digestSizes.length} "Needs HQ" digests in 2 h, median ${median(digestSizes)} characters`);
  add("wakeups.no-empty-replies", empty === 0, `${empty} HQ replies in 2 h said nothing changed`);
  // Indexed scan of active threads via orchestration_v2_projection_threads_active_shell_idx(updated_at).
  const active = db.query("select thread_id as id, created_at as created, payload_json as p from orchestration_v2_projection_threads where deleted_at is null and archived_at is null and updated_at >= ? order by updated_at desc limit 60").all(since) as { id: string; created: string; p: string }[];
  const recentCreated = active.filter((t) => t.created >= since);
  const picks = recentCreated.map((t) => { try { return JSON.parse(t.p).modelSelection ?? {}; } catch { return {}; } });
  const unsetNeon = picks.filter((m) => m.model === "gemini-4-neon" && !(m.options ?? []).length).length;
  const high = picks.filter((m) => /high|max/i.test(String(m.model ?? "")) || (m.options ?? []).some((o: { value?: string }) => /^(high|xhigh|max|low)$/.test(String(o.value)))).length;
  add("models.neon-set-to-medium", unsetNeon === 0, `${unsetNeon} Neon threads started in 2 h with no effort set (T3's default is high)`);
  add("models.none-off-medium", high === 0, `${high} threads started in 2 h on a high, max or low setting`);
  // Managing: what HQ sends workers, and whether a worker with repeated wall-kills of the same command was intervened on
  // or recovered. Reads only each active thread's newest 250 turn items via (thread_id, ordinal).
  const cheers = sent.filter((m) => /\b(nice work|great work|awesome|excellent|good (catch|job|work|honest)|well done|keep going|keep rolling|go ahead onto|carry on)\b/i.test(m.slice(0, 400)) && !/review|audit/i.test(m.slice(0, 300))).length;
  add("managing.messages-change-something", cheers * 10 <= sent.length, `${cheers} of ${sent.length} messages HQ sent workers in 2 h were praise or "keep going"`);
  let unnoticed = 0;
  for (const t of active) {
    const items = db.query("select type, status, updated_at as at, payload_json as p from orchestration_v2_projection_turn_items where thread_id = ? order by ordinal desc limit 250").all(t.id) as { type: string; status: string; at: string; p: string }[];
    const killsByCmd = new Map<string, string[]>();
    const okByCmd = new Map<string, string>();
    let lastRealMsg = "";
    for (const r of items) {
      if (r.at < since) continue;
      if (r.type === "user_message" && !isAutomatedNotice(r.p)) {
        if (r.at > lastRealMsg) lastRealMsg = r.at;
      } else if (r.type === "command_execution") {
        const id = cmdIdentity(r.p);
        if (r.status === "failed" && r.p.includes("[wall] killed at")) {
          const arr = killsByCmd.get(id) ?? [];
          arr.push(r.at);
          killsByCmd.set(id, arr);
        } else if (r.status === "completed") {
          if (r.at > (okByCmd.get(id) ?? "")) okByCmd.set(id, r.at);
        }
      }
    }
    let stuck = false;
    for (const [id, times] of killsByCmd) {
      if (times.length < 2) continue;
      times.sort();
      const lastKill = times[times.length - 1];
      const recovered = (okByCmd.get(id) ?? "") > lastKill;
      const intervened = lastRealMsg > lastKill;
      if (!recovered && !intervened) { stuck = true; break; }
    }
    if (stuck) unnoticed += 1;
  }
  // Bouncing: turns that end within two minutes of starting. A chat woken to do a minute of work, answer and stop is paying
  // for a whole wake-up (its context read again) to move a sentence. Counted per chat from the runs table, by its own index.
  const runCols = (db.query("pragma table_info(orchestration_v2_projection_runs)").all() as { name: string }[]).map((c) => c.name);
  const startCol = runCols.includes("started_at") ? "coalesce(started_at, requested_at)" : "requested_at";
  let turns = 0, short = 0;
  const shortBy: [string, number, number][] = [];
  for (const t of active) {
    if (hqThreads.some((h) => h.id === t.id)) continue;
    const rs = db.query(`select ${startCol} as s, completed_at as e from orchestration_v2_projection_runs where thread_id = ? and completed_at >= ? order by ordinal desc limit 200`).all(t.id, since) as { s: string | null; e: string | null }[];
    const lens = rs.filter((r) => r.s && r.e).map((r) => Date.parse(r.e!) - Date.parse(r.s!));
    const quick = lens.filter((ms) => ms < 120_000).length;
    turns += lens.length; short += quick;
    let title = ""; try { title = String(JSON.parse(t.p).title ?? ""); } catch {}
    if (quick >= 3) shortBy.push([title.slice(0, 40) || t.id.slice(-10), quick, lens.length]);
  }
  // Sent back: how long a worker with open work sat stopped before hq's own push reached it. hq reads the product's score
  // before it writes that push, so a slow score is minutes of a worker doing nothing, every time it stops.
  const gaps: number[] = [];
  for (const t of active) {
    const pushes = db.query("select requested_at as at, ordinal as n from orchestration_v2_projection_runs where thread_id = ? and requested_at >= ? order by ordinal desc limit 200").all(t.id, since) as { at: string; n: number }[];
    for (const p of pushes) {
      const said = db.query("select payload_json as p from orchestration_v2_projection_messages where thread_id = ? and role = 'user' and created_at = ? limit 1").get(t.id, p.at) as { p: string } | null;
      if (!said || !/^(Your goal still has work open|Still failing in )/.test(text(said))) continue;
      const before = db.query("select completed_at as e from orchestration_v2_projection_runs where thread_id = ? and ordinal = ?").get(t.id, p.n - 1) as { e: string | null } | null;
      if (before?.e) gaps.push(Date.parse(p.at) - Date.parse(before.e));
    }
  }
  add("bouncing.sent-back-within-a-minute", median(gaps) <= 60_000, `${gaps.length} workers sent back to open work in 2 h waited a median ${secs(median(gaps))} stopped first, the longest ${secs(Math.max(0, ...gaps))}`);
  shortBy.sort((a, b) => b[1] - a[1]);
  add("bouncing.turns-do-real-work", short * 4 <= turns, `${short} of ${turns} worker turns in 2 h ended within two minutes${shortBy.length ? ` (${shortBy.slice(0, 4).map(([n, q, all]) => `${n}: ${q} of ${all}`).join("; ")})` : ""}`);
  add("managing.no-stuck-worker-unnoticed", unnoticed === 0, `${unnoticed} workers had the same command killed twice or more in 2 h without recovery or intervention`);
  db.close();
} catch (e) {
  add("wakeups.store-readable", false, `T3's store could not be read: ${String(e).slice(0, 120)}`);
}

// The standing text every agent is handed.
const rulings = Bun.spawnSync(["memo", "rules"], { windowsHide: true }).stdout.toString();
const global = read(path.join(home, ".claude", "CLAUDE.md")).split(/\s+/).filter(Boolean).length;
add("rules.rulings-all-fit", rulings.length > 0 && Buffer.byteLength(rulings) <= 6000, `${Buffer.byteLength(rulings)} bytes of rulings; agents are shown the newest 6,000`);
add("rules.global-file-short", global > 0 && global <= 750, `${global} words in the global file`);
// HQ and the Gemini workers read T3's own copy of the rules; it sat on the 2026-12-21 text for four days.
const profiles = path.join(home, ".t3", "userdata", "providers", "antigravity");
const oldCopies = (existsSync(profiles) ? readdirSync(profiles) : []).filter((d) => existsSync(path.join(profiles, d, "GEMINI.md")) && read(path.join(profiles, d, "GEMINI.md")) !== read(path.join(home, ".gemini", "GEMINI.md"))).length;
add("rules.gemini-workers-read-todays-rules", oldCopies === 0, `${oldCopies} Gemini profiles hold an old copy of the rules`);
add("rules.no-worker-cap", !/helpers at a time/.test(read(expandHome(config.promptPolicy))), "the hint every worker gets must not cap helpers");

// Ghosts: processes an agent started that nothing owns any more. compute ends them on every machine (ghosts.ts) and the
// PC's pass writes the last count per machine here.
type Machine = { name: string; ownerless?: number; ownerlessMb?: number; error?: string };
let sweep: { at: string; machines: Machine[] } | null = null;
try { sweep = JSON.parse(read(path.join(home, ".compute-fleet", "ghosts.json"))); } catch {}
const fresh = sweep !== null && Date.now() - Date.parse(sweep.at) < 10 * 60_000;
// A machine with an `until` date is leaving: from that day it is no longer one to count.
for (const { id, name } of config.machines.filter((x) => !x.until || Date.now() < Date.parse(x.until))) {
  const m = fresh ? sweep!.machines.find((x) => x.name === name) : undefined;
  add(`ghosts.none-on-${id}`, m?.ownerless === 0, m?.ownerless === undefined
    ? `no ghost count for ${name} in the last 10 minutes${m?.error ? ` (${m.error})` : ""}`
    : `${m.ownerless} agent processes on ${name} have no live owner, holding ${m.ownerlessMb} MB`);
}

// The recorder's signing key must be out of the builders' reach.
add("locks.openark-key-out-of-reach", !existsSync(path.join(home, ".openark-recorder")), "a recorder key in the shared user's home can be used by any builder");

console.log(JSON.stringify({ product: "Dev loop", matched: features.filter((f) => f.pass).length, total: features.length, features }));
