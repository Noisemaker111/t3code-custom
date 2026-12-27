// why-stopped: for every worker turn that ended in the last hours, what the worker was doing when it stopped and what
// started it again. Reads T3's store only. `hq why-stopped [hours]`
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import path from "node:path";

const hours = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 6);
const since = new Date(Date.now() - hours * 3600_000).toISOString();
const db = new Database(path.join(homedir(), ".t3", "userdata", "statev2.sqlite"), { readonly: true });
db.exec("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;");
if (process.argv.includes("--schema")) {
  for (const t of ["orchestration_v2_projection_turn_items", "orchestration_v2_projection_runs", "orchestration_v2_projection_messages"]) console.log(t, (db.query(`pragma table_info(${t})`).all() as { name: string }[]).map((c) => c.name).join(","));
  process.exit(0);
}
const hq = db.query("select project_id as id from projection_projects where title = 'HQ' and deleted_at is null limit 1").get() as { id: string } | null;
const threads = db.query("select thread_id as id, project_id as proj, title, payload_json as p from orchestration_v2_projection_threads where deleted_at is null and archived_at is null and updated_at >= ? order by updated_at desc limit 80").all(since) as { id: string; proj: string; title: string; p: string }[];
type Stop = { thread: string; model: string; secs: number; why: string; woke: string; gap: number; said: string };
const stops: Stop[] = [];
for (const t of threads) {
  if (t.proj === hq?.id) continue;
  let model = ""; try { model = String(JSON.parse(t.p).modelSelection?.model ?? ""); } catch {}
  const runs = db.query("select run_id as id, ordinal as n, status, requested_at as req, requested_at as s, completed_at as e from orchestration_v2_projection_runs where thread_id = ? and completed_at >= ? order by ordinal").all(t.id, since) as { id: string; n: number; status: string; req: string; s: string; e: string }[];
  for (const r of runs) {
    const items = db.query("select type, status, payload_json as p from orchestration_v2_projection_turn_items where thread_id = ? and run_id = ? order by ordinal desc limit 12").all(t.id, r.id) as { type: string; status: string; p: string }[];
    let said = "", lastTool = "";
    for (const it of items) {
      let d: any = {}; try { d = JSON.parse(it.p); } catch {}
      if (!said && it.type === "assistant_message") said = String(d.text ?? "").trim();
      if (!lastTool && (it.type === "dynamic_tool" || it.type === "command_execution")) lastTool = String(d.toolName ?? d.input?.command ?? d.input ?? "").slice(0, 200);
    }
    const next = db.query("select requested_at as req, run_id as id from orchestration_v2_projection_runs where thread_id = ? and ordinal = ?").get(t.id, r.n + 1) as { req: string; id: string } | null;
    let woke = "nothing yet";
    if (next) {
      const m = db.query("select payload_json as p from orchestration_v2_projection_messages where thread_id = ? and role = 'user' and run_id = ? order by created_at limit 1").get(t.id, next.id) as { p: string } | null;
      let d: any = {}; try { d = JSON.parse(m?.p ?? "{}"); } catch {}
      const text = String(d.text ?? "");
      woke = /^(Your goal still has work open|Still failing in )/.test(text) ? "hq's push"
        : /^\[T3 Code: (system notice|delegated task)/.test(text) || /pull request #?\d+/i.test(text.slice(0, 200)) && d.createdBy !== "agent" && !d.senderThreadId ? "T3 notice (PR or job)"
        : /background|task-notification|finished|completed|exit code/i.test(text.slice(0, 300)) && !d.senderThreadId ? "its own job ended"
        : d.senderThreadId ? (String(d.senderThreadId).startsWith("9ee2685f") ? "HQ wrote" : "another worker wrote")
        : d.createdBy === "user" ? "Jon or system wrote" : "other";
    }
    const tail = said.slice(-400);
    const why = r.status !== "completed" ? `run ${r.status}`
      : /watch_pull_request/.test(lastTool) || /\b(watching|opened and linked|PR #?\d+ (is )?(open|queued|in the (merge )?queue)|until it (merges|lands))/i.test(tail) ? "opened or watched a pull request"
      : /\b(waiting (for|on)|still waiting|running in the background|will (report|check) (back )?when|once (it|the run) (finishes|completes))/i.test(tail) ? "started a job and stopped to wait"
      : /\?\s*$/.test(tail) || /\b(want me to|should i|shall i|let me know)\b/i.test(tail) ? "asked or offered"
      : /\b(blocked|can't|cannot|waits? on|needs? (the )?recorder|is with the recorder|needs? HQ)\b/i.test(tail) ? "says it is blocked on someone"
      : said ? "reported and stopped" : "no words";
    stops.push({ thread: t.title.slice(0, 44), model, secs: Math.round((Date.parse(r.e) - Date.parse(r.s)) / 1000), why, woke, gap: next ? Math.round((Date.parse(next.req) - Date.parse(r.e)) / 1000) : -1, said: tail.replace(/\s+/g, " ").slice(-160) });
  }
}
const tally = (key: (s: Stop) => string) => { const m = new Map<string, Stop[]>(); for (const s of stops) m.set(key(s), [...(m.get(key(s)) ?? []), s]); return [...m].sort((a, b) => b[1].length - a[1].length); };
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
console.log(`${stops.length} worker turns ended in ${hours} h across ${new Set(stops.map((s) => s.thread)).size} chats`);
console.log("\nWhy it stopped:");
for (const [k, v] of tally((s) => s.why)) console.log(`  ${String(v.length).padStart(4)}  ${k}  (median turn ${med(v.map((s) => s.secs))} s)`);
console.log("\nWhat started it again:");
for (const [k, v] of tally((s) => s.woke)) console.log(`  ${String(v.length).padStart(4)}  ${k}  (median wait ${med(v.filter((s) => s.gap >= 0).map((s) => s.gap))} s)`);
console.log("\nBy model:");
for (const [k, v] of tally((s) => s.model)) console.log(`  ${String(v.length).padStart(4)}  ${k}  median turn ${med(v.map((s) => s.secs))} s; ${tally.call(null, (s) => s.why).length ? [...new Map(v.map((s) => [s.why, v.filter((x) => x.why === s.why).length]))].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => `${n} ${w}`).join(", ") : ""}`);
if (process.argv.includes("--samples")) for (const [k, v] of tally((s) => s.why)) { console.log(`\n== ${k}`); for (const s of v.slice(0, 6)) console.log(`  [${s.thread} | ${s.secs}s] …${s.said}`); }
