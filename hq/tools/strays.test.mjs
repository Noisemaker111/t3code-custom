// strays: where the report finds threads typed in outside HQ. Run with `node --test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { report } from "./strays.ts";

const HQ_ROOT = "C:/Users/someone/Projects/hq";
const NOW = new Date("2026-12-22T12:00:00.000Z");

/** The part of bun:sqlite's Database that `report` and these rows use, over Node's own sqlite. */
function memory() {
  const db = new DatabaseSync(":memory:");
  return { run: (sql, params = []) => db.prepare(sql).run(...params), query: (sql) => db.prepare(sql) };
}

function store() {
  const db = memory();
  db.run("create table projection_projects (project_id text, title text, workspace_root text, created_at text, deleted_at text)");
  db.run("create table orchestration_v2_projection_threads (thread_id text, project_id text, title text, updated_at text, archived_at text, deleted_at text, payload_json text)");
  db.run("create table orchestration_v2_projection_messages (thread_id text, role text, created_at text, payload_json text)");
  db.run("insert into projection_projects values ('hq', 'HQ', 'C:\\Users\\someone\\Projects\\hq', '2026-12-21T00:00:00.000Z', null)");
  db.run("insert into projection_projects values ('game', 'Game', 'C:/Users/someone/Projects/game', '2026-11-01T00:00:00.000Z', null)");
  return db;
}

function thread(db, id, project, payload, updatedAt = "2026-12-22T00:00:00.000Z") {
  const full = { createdBy: "user", lineage: { parentThreadId: null, rootThreadId: id }, settledAt: null, settledOverride: null, ...payload };
  db.run("insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)", [id, project, id, updatedAt, JSON.stringify(full)]);
}

function typed(db, threadId, at, createdBy = "user", senderThreadId) {
  db.run("insert into orchestration_v2_projection_messages values (?, 'user', ?, ?)", [threadId, at, JSON.stringify({ createdBy, senderThreadId })]);
}

test("passes when Jon only types in HQ and everything else is a settled or HQ-sent thread", () => {
  const db = store();
  thread(db, "hq-main", "hq", {});
  typed(db, "hq-main", "2026-12-22T10:00:00.000Z");
  thread(db, "worker", "game", { createdBy: "agent" });
  typed(db, "worker", "2026-12-22T10:05:00.000Z", "agent", "hq-main");
  thread(db, "other-agent", "game", { createdBy: "agent" });
  typed(db, "other-agent", "2026-12-22T10:06:00.000Z", "agent", "some-other-thread");
  thread(db, "old", "game", { settledOverride: "settled" }, "2026-12-01T00:00:00.000Z");

  const r = report(db, HQ_ROOT, NOW);
  assert.equal(r.failing, false);
  assert.equal(r.typedInHq, 1);
  assert.equal(r.typedElsewhere, 0);
  assert.deepEqual(r.strays, []);
  assert.deepEqual(r.workers.map((t) => t.id), ["worker"]);
});

test("fails while a thread Jon started outside HQ is still open, even from before HQ began", () => {
  const db = store();
  thread(db, "hq-main", "hq", {});
  thread(db, "leftover", "game", {}, "2026-12-19T00:00:00.000Z");

  const r = report(db, HQ_ROOT, NOW);
  assert.equal(r.failing, true);
  assert.deepEqual(r.strays.map((t) => t.id), ["leftover"]);
});

test("fails when Jon typed outside HQ in the last day, and recovers once a day has passed and the thread is settled", () => {
  const db = store();
  thread(db, "hq-main", "hq", {});
  thread(db, "side", "game", { settledOverride: "settled" });
  typed(db, "side", "2026-12-22T09:00:00.000Z");

  const fresh = report(db, HQ_ROOT, NOW);
  assert.equal(fresh.failing, true);
  assert.equal(fresh.typedElsewhereLastDay, 1);

  const later = report(db, HQ_ROOT, new Date("2026-12-24T12:00:00.000Z"));
  assert.equal(later.failing, false);
  assert.equal(later.typedElsewhere, 1);
});

test("counts delegate children of an HQ thread as workers and never as strays", () => {
  const db = store();
  thread(db, "hq-main", "hq", {});
  thread(db, "child", "hq", { createdBy: "agent", lineage: { parentThreadId: "hq-main", rootThreadId: "hq-main" } });

  const r = report(db, HQ_ROOT, NOW);
  assert.deepEqual(r.strays, []);
  assert.equal(r.failing, false);
});

test("fails when no T3 project points at the HQ folder", () => {
  const db = store();
  assert.equal(report(db, "C:/somewhere/else", NOW).failing, true);
});
