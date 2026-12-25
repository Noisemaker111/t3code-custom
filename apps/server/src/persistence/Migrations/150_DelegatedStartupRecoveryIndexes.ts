import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup recovery usually finds nothing here, and without these it reads every run and subagent
  // to learn that. ProjectionStore.getRecoveryThreadIds must spell the same predicates.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_delegated_pipeline_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedPipeline') = 'object'
      ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_unplanned_completion_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
    WHERE origin = 'app_owned'
      AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND completion_delivery_state IS NULL
  `;
});
