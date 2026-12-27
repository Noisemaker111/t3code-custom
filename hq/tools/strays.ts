// strays check: this PC (it reads T3's live thread store, which exists only on the machine running T3)
// strays: where Jon's attention and HQ's workers are, read from T3's own thread store (read-only).
//   hq strays            open threads Jon started outside HQ, where he typed since HQ began, and HQ's workers
//   hq strays --workers  only the workers HQ sent (always exits 0)
//   hq strays --json     the same facts as JSON
// Exits 1 while a thread Jon started outside HQ is still open, he typed outside HQ in the last 24 hours,
// HQ's latest answer to him involved digging in repos itself, or ownership is broken (hq owners --check).
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hqBin, hqRoot as configuredRoot } from "./settings.ts";

/** Whether HQ's own guard (`hq guard`) would have refused this call from the HQ folder. */
function refused(tool_name: string, tool_input: unknown, root: string): boolean {
  const r = Bun.spawnSync([hqBin(), "guard", "--root", root], {
    stdin: Buffer.from(JSON.stringify({ tool_name, tool_input, cwd: root })),
    env: { ...process.env, HQ_HOOK_LOG: "off" },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  if (r.exitCode !== 0) throw new Error(`hq guard failed: ${r.stderr}`);
  return r.stdout.toString().includes('"permissionDecision":"deny"');
}

export type Thread = {
  id: string;
  title: string;
  project: string;
  inHq: boolean;
  open: boolean;
  startedByJon: boolean;
  snoozedUntil: string | null;
  updatedAt: string;
  sentFromHq: boolean;
  typedSinceHq: number;
  lastTyped: string | null;
};

export type Report = {
  hqProject: string | null;
  since: string | null;
  typedInHq: number;
  typedElsewhere: number;
  typedElsewhereLastDay: number;
  strays: Thread[];
  workers: Thread[];
  failing: boolean;
};

const samePath = (a: string, b: string) =>
  path.resolve(a).replaceAll("\\", "/").toLowerCase() === path.resolve(b).replaceAll("\\", "/").toLowerCase();

export function report(db: Database, hqRoot: string, now = new Date()): Report {
  const projects = db.query("select project_id, title, workspace_root, created_at from projection_projects where deleted_at is null").all() as {
    project_id: string;
    title: string;
    workspace_root: string;
    created_at: string;
  }[];
  const hq = projects.find((p) => samePath(p.workspace_root, hqRoot));
  const titles = new Map(projects.map((p) => [p.project_id, p.title]));
  const since = hq?.created_at ?? null;

  const rows = db
    .query("select thread_id, project_id, title, updated_at, payload_json from orchestration_v2_projection_threads where deleted_at is null and archived_at is null")
    .all() as { thread_id: string; project_id: string; title: string; updated_at: string; payload_json: string }[];

  const hqThreads = new Set(rows.filter((r) => hq && r.project_id === hq.project_id).map((r) => r.thread_id));
  const typed = db.query(
    "select created_at, payload_json from orchestration_v2_projection_messages where thread_id = ? and role = 'user' and created_at >= ?",
  );
  const firstMessage = db.query(
    "select payload_json from orchestration_v2_projection_messages where thread_id = ? and role = 'user' order by created_at limit 1",
  );
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

  const threads: Thread[] = [];
  let typedInHq = 0;
  let typedElsewhere = 0;
  let typedElsewhereLastDay = 0;
  for (const r of rows) {
    const p = JSON.parse(r.payload_json);
    const lineage = p.lineage ?? {};
    const topLevel = lineage.parentThreadId == null;
    const inHq = hqThreads.has(r.thread_id);
    // T3 stamps the launching thread on a launched thread's first message; delegate children carry it in their lineage.
    const sender = topLevel && !inHq && p.createdBy !== "user" ? (firstMessage.get(r.thread_id) as { payload_json: string } | null) : null;
    const sentFromHq =
      !inHq && (hqThreads.has(sender ? JSON.parse(sender.payload_json).senderThreadId : undefined) || (!topLevel && hqThreads.has(lineage.rootThreadId)));
    let typedSinceHq = 0;
    let lastTyped: string | null = null;
    if (since && topLevel && r.updated_at >= since) {
      for (const m of typed.all(r.thread_id, since) as { created_at: string; payload_json: string }[]) {
        if (JSON.parse(m.payload_json).createdBy !== "user") continue;
        typedSinceHq++;
        if (!lastTyped || m.created_at > lastTyped) lastTyped = m.created_at;
        if (inHq) typedInHq++;
        else {
          typedElsewhere++;
          if (m.created_at >= dayAgo) typedElsewhereLastDay++;
        }
      }
    }
    if (!topLevel && !sentFromHq) continue;
    threads.push({
      id: r.thread_id,
      title: r.title,
      project: titles.get(r.project_id) ?? r.project_id,
      inHq,
      open: p.settledAt == null && p.settledOverride !== "settled",
      startedByJon: p.createdBy === "user",
      snoozedUntil: p.snoozedUntil ?? null,
      updatedAt: r.updated_at,
      sentFromHq,
      typedSinceHq,
      lastTyped,
    });
  }

  const strays = threads
    .filter((t) => !t.inHq && !t.sentFromHq && ((t.open && t.startedByJon) || t.typedSinceHq > 0))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const workers = threads.filter((t) => t.sentFromHq && t.open).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const failing = !hq || strays.some((t) => t.open) || typedElsewhereLastDay > 0;
  return { hqProject: hq?.title ?? null, since, typedInHq, typedElsewhere, typedElsewhereLastDay, strays, workers, failing };
}

export type Answer = { asked: string; said: string; firstReplySeconds: number | null; digs: number };

/** How HQ answered Jon's latest messages: seconds until its first words, and how many times it went digging itself. */
export function answers(db: Database, hqRoot: string, last = 5): Answer[] {
  const hq = (db.query("select project_id, workspace_root from projection_projects where deleted_at is null").all() as { project_id: string; workspace_root: string }[]).find(
    (p) => samePath(p.workspace_root, hqRoot),
  );
  if (!hq) return [];
  const items = db.query("select type, payload_json from orchestration_v2_projection_turn_items where thread_id = ? and run_id = ? order by ordinal");
  const asks = db
    .query(
      "select i.thread_id, i.run_id, i.payload_json from orchestration_v2_projection_turn_items i join orchestration_v2_projection_threads t on t.thread_id = i.thread_id where t.project_id = ? and i.type = 'user_message' order by i.updated_at desc limit 200",
    )
    .all(hq.project_id) as { thread_id: string; run_id: string; payload_json: string }[];
  const out: Answer[] = [];
  for (const ask of asks) {
    const message = JSON.parse(ask.payload_json);
    if (message.createdBy !== "user" || out.length >= last) continue;
    let firstReply: string | null = null;
    let digs = 0;
    for (const item of items.all(ask.thread_id, ask.run_id) as { type: string; payload_json: string }[]) {
      const p = JSON.parse(item.payload_json);
      if (item.type === "assistant_message" && !firstReply) firstReply = p.startedAt;
      if (item.type === "command_execution" && refused("Bash", { command: String(p.input ?? "") }, hqRoot)) digs++;
      if (item.type === "dynamic_tool" && typeof p.input === "object" && refused(String(p.toolName), p.input ?? {}, hqRoot)) digs++;
    }
    out.push({
      asked: message.startedAt,
      said: String(message.text ?? "").replace(/\s+/g, " ").slice(0, 60),
      firstReplySeconds: firstReply ? Math.round((new Date(firstReply).getTime() - new Date(message.startedAt).getTime()) / 1000) : null,
      digs,
    });
  }
  return out;
}

function link(t: Thread, environmentId: string) {
  return `[${t.title}](t3-thread://v2/${environmentId}/${t.id})`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(0, 8).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    process.exit(0);
  }
  const userdata = path.join(os.homedir(), ".t3", "userdata");
  const dbFlag = args.indexOf("--db");
  const dbPath = dbFlag >= 0 ? args[dbFlag + 1] : path.join(userdata, "statev2.sqlite");
  const envFile = path.join(userdata, "environment-id");
  const environmentId = existsSync(envFile) ? readFileSync(envFile, "utf8").trim() : "local";
  if (!existsSync(dbPath)) {
    // Happens when a compound shell line is moved to another machine: T3's thread store lives only where T3 runs.
    console.log(`T3's thread store is not on this machine (${os.hostname()}: ${dbPath}). Run strays by itself on the PC that runs T3.`);
    process.exit(2);
  }
  const { Database } = await import("bun:sqlite");
  const db = new Database(dbPath, { readonly: true });
  const rootFlag = args.indexOf("--root");
  const hqRoot = rootFlag >= 0 ? args[rootFlag + 1] : configuredRoot();
  const now = new Date();
  const r = report(db, hqRoot, now);
  const answered = answers(db, hqRoot);
  const check = Bun.spawnSync([hqBin(), "owners", "--check"], { stdout: "pipe", stderr: "pipe", windowsHide: true });
  const owners = check.exitCode === 0 ? [] : `${check.stdout}${check.stderr}`.trim().split("\n");
  db.close();
  const dugLast = (answered[0]?.digs ?? 0) > 0;
  const failing = r.failing || dugLast || owners.length > 0;

  if (args.includes("--json")) {
    console.log(JSON.stringify({ ...r, answers: answered, owners, failing }, null, 2));
  } else if (!r.hqProject) {
    console.log("No T3 project points at this folder, so there is no HQ to measure against.");
  } else {
    const workerLines = r.workers.map((t) => `  ${t.project}: ${link(t, environmentId)} (last activity ${t.updatedAt})`);
    if (!args.includes("--workers")) {
      const total = r.typedInHq + r.typedElsewhere;
      console.log(
        `Since HQ began (${r.since}): Jon typed ${r.typedInHq} of ${total} messages in HQ, ${r.typedElsewhere} elsewhere (${r.typedElsewhereLastDay} in the last 24 hours).`,
      );
      console.log(r.strays.length ? "Threads outside HQ that Jon started or typed in:" : "No threads outside HQ need folding in.");
      for (const t of r.strays) {
        const state = !t.open ? "settled" : t.snoozedUntil ? `open, snoozed until ${t.snoozedUntil}` : "open";
        const typedNote = t.typedSinceHq ? `, ${t.typedSinceHq} typed since HQ began` : "";
        console.log(`  ${t.project}: ${link(t, environmentId)} (${state}${typedNote})`);
      }
    }
    console.log(workerLines.length ? `Workers HQ sent that are still open:\n${workerLines.join("\n")}` : "No open workers sent from HQ.");
    if (!args.includes("--workers") && answered.length) {
      console.log(owners.length ? `Ownership is broken:\n${owners.map((o) => `  ${o}`).join("\n")}` : "Ownership: every worker belongs to HQ, no helper threads, no notice reached a non-owner.");
      console.log("How HQ answered Jon, newest first (seconds to its first words, times it went digging itself):");
      for (const a of answered) console.log(`  ${a.asked}  first words after ${a.firstReplySeconds ?? "?"}s, dug ${a.digs}x  "${a.said}"`);
    }
  }
  process.exit(failing && !args.includes("--workers") ? 1 : 0);
}
