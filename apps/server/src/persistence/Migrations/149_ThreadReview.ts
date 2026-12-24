import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE papercut_cards ADD COLUMN category TEXT NOT NULL DEFAULT 'papercut'`;
  yield* sql`ALTER TABLE papercut_cards ADD COLUMN target TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE papercut_cards ADD COLUMN issue_url TEXT`;
  // Turn items up to reviewed_position are done; up to requested_position are still owed.
  yield* sql`CREATE TABLE thread_review_cursors (
    thread_id TEXT PRIMARY KEY, reviewed_position INTEGER NOT NULL,
    requested_position INTEGER NOT NULL
  )`;
  yield* sql`DROP TABLE papercut_runs`;
});
