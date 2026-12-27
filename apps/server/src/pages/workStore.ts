// oxlint-disable effecttsgo/global-date -- runs in its own thread, on a read-only connection of its own.
// What the pages read from T3's store. It walks thousands of steps, so only a worker thread runs it.
import * as NodeSqlite from "node:sqlite";

import type { DashboardThread, UsageModel, WorkReport } from "@t3tools/shared/pageSections";
import {
  analyzeWork,
  normalizeModelName,
  normalizeProvider,
  type ThreadModel,
  type WorkItem,
} from "./agentWork.ts";

const DAY = 86_400_000;
const THREADS = 75;
const STEPS = 10_000;

type Row = Record<string, NodeSqlite.SQLOutputValue>;
const text = (value: NodeSqlite.SQLOutputValue | undefined) =>
  typeof value === "string" ? value : null;

interface ThreadPayload {
  readonly modelSelection?: { readonly model?: string; readonly instanceId?: string };
  readonly branch?: string | null;
}
const payloadOf = (row: Row) => JSON.parse(text(row["payload_json"]) ?? "{}") as ThreadPayload;

function took(startedAt: string | null, completedAt: string | null): number {
  const ms = startedAt && completedAt ? Date.parse(completedAt) - Date.parse(startedAt) : 0;
  return ms > 0 ? ms : 0;
}

const openStore = (dbPath: string) => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });

const projectTitles = (db: NodeSqlite.DatabaseSync) =>
  new Map(
    (
      db
        .prepare("SELECT project_id, title FROM projection_projects WHERE deleted_at IS NULL")
        .all() as Row[]
    ).map((p) => [String(p["project_id"]), String(p["title"])]),
  );

const STEP_COLUMNS = `
  SELECT turn_item_id, thread_id, run_id, type, status, updated_at,
    json_extract(payload_json, '$.startedAt') AS started_at,
    json_extract(payload_json, '$.completedAt') AS completed_at,
    json_extract(payload_json, '$.title') AS title,
    CASE WHEN type = 'dynamic_tool' THEN json_extract(payload_json, '$.toolName') END AS tool_name,
    CASE WHEN type = 'command_execution' THEN json_extract(payload_json, '$.exitCode') END AS exit_code,
    CASE WHEN type = 'file_change' THEN json_extract(payload_json, '$.fileName') END AS file_name,
    CASE WHEN type = 'error' OR status = 'failed' THEN json_extract(payload_json, '$.failure.message') END AS failure,
    CASE WHEN type = 'reasoning' THEN substr(json_extract(payload_json, '$.text'), 1, 1500) END AS thought,
    CASE WHEN type IN ('command_execution', 'dynamic_tool') THEN substr(
      CASE WHEN json_type(payload_json, '$.input') = 'text' THEN json_extract(payload_json, '$.input')
      ELSE coalesce(
        json_extract(payload_json, '$.input.command'),
        json_extract(payload_json, '$.input.cmd'),
        json_extract(payload_json, '$.input.CommandLine'),
        json_extract(payload_json, '$.input.Path'),
        json_extract(payload_json, '$.input.path'),
        json_extract(payload_json, '$.input.query'),
        json_extract(payload_json, '$.input.Prompt'),
        json_extract(payload_json, '$.input')
      ) END, 1, 900) END AS input
  FROM orchestration_v2_projection_turn_items
  WHERE thread_id = ?
    AND +type IN ('reasoning', 'command_execution', 'dynamic_tool', 'file_change', 'error', 'compaction', 'run_interrupt_request')
  ORDER BY ordinal DESC
  LIMIT ?`;

export function readWork(
  dbPath: string,
  days: number,
  usage: ReadonlyArray<UsageModel>,
  now: number,
): WorkReport {
  const db = openStore(dbPath);
  try {
    const titles = projectTitles(db);
    // The threads first: the steps are then found by thread, without walking the whole table.
    const threads = db
      .prepare(
        `SELECT thread_id, project_id, title, default_provider, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND updated_at >= ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(new Date(now - days * DAY).toISOString(), THREADS) as Row[];
    const threadModels = new Map<string, ThreadModel>();
    const items: WorkItem[] = [];
    const steps = db.prepare(STEP_COLUMNS);
    const perThread = Math.max(80, Math.ceil(STEPS / Math.max(threads.length, 1)));
    for (const thread of threads) {
      const threadId = String(thread["thread_id"]);
      const projectId = text(thread["project_id"]);
      const { modelSelection } = payloadOf(thread);
      if (modelSelection?.model)
        threadModels.set(threadId, {
          provider: normalizeProvider(
            modelSelection.instanceId ?? text(thread["default_provider"]),
          ),
          model: normalizeModelName(modelSelection.model),
        });
      for (const row of (steps.all(threadId, perThread) as Row[]).toReversed()) {
        const startedAt = text(row["started_at"]);
        items.push({
          id: String(row["turn_item_id"]),
          threadId,
          threadTitle: text(thread["title"]) || "Untitled thread",
          projectId,
          projectTitle: (projectId && titles.get(projectId)) || "No project",
          runId: String(row["run_id"]),
          type: String(row["type"]),
          status: String(row["status"]),
          title: text(row["title"]),
          toolName: text(row["tool_name"]),
          text: text(row["thought"]),
          input: text(row["input"]),
          exitCode: typeof row["exit_code"] === "number" ? row["exit_code"] : null,
          fileName: text(row["file_name"]),
          failureMessage: text(row["failure"]),
          startedAt,
          updatedAt: String(row["updated_at"]),
          durationMs: took(startedAt, text(row["completed_at"])),
        });
      }
    }
    return analyzeWork(items, {
      windowDays: days,
      threadsScanned: threads.length,
      threadModels,
      usage,
    });
  } finally {
    db.close();
  }
}

export function readThreads(dbPath: string, limit = 40): ReadonlyArray<DashboardThread> {
  const db = openStore(dbPath);
  try {
    const titles = projectTitles(db);
    const working = new Map(
      (
        db
          .prepare(
            `SELECT thread_id, status FROM orchestration_v2_projection_runs
             WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`,
          )
          .all() as Row[]
      ).map((r) => [String(r["thread_id"]), String(r["status"])]),
    );
    const rows = db
      .prepare(
        `SELECT thread_id, project_id, title, default_provider, updated_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((r) => {
      const { modelSelection, branch } = payloadOf(r);
      const projectId = text(r["project_id"]);
      return {
        id: String(r["thread_id"]),
        projectId,
        projectTitle: (projectId && titles.get(projectId)) || "No project",
        title: text(r["title"]) || "Untitled thread",
        provider: modelSelection?.instanceId ?? text(r["default_provider"]),
        model: modelSelection?.model ?? null,
        status: working.get(String(r["thread_id"])) ?? "idle",
        branch: branch ?? null,
        updatedAt: String(r["updated_at"]),
      };
    });
  } finally {
    db.close();
  }
}
