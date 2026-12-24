import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE papercut_cards (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo_name TEXT NOT NULL, title TEXT NOT NULL,
    what_happened TEXT NOT NULL, why_it_happened TEXT NOT NULL, fix_prompt TEXT NOT NULL,
    status TEXT NOT NULL, occurrences INTEGER NOT NULL, source_thread_ids TEXT NOT NULL,
    fix_thread_id TEXT, fix_environment_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`;
  // A run can report completion more than once; the watcher reads each one once.
  yield* sql`CREATE TABLE papercut_runs (run_id TEXT PRIMARY KEY)`;
});
