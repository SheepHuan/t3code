import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Rebuild the prompt-reference partial index for databases created before its json_valid guard.
  // Only the nested CASE keeps SQLite from evaluating json_type on damaged payloads.
  yield* sql`DROP INDEX IF EXISTS idx_orchestration_events_prompt_sequence`;
  yield* sql`
    CREATE INDEX idx_orchestration_events_prompt_sequence
    ON orchestration_events(
      sequence,
      CASE
        WHEN json_valid(payload_json) THEN
          CASE
            WHEN json_type(payload_json, '$.promptSequence') = 'integer'
              THEN json_extract(payload_json, '$.promptSequence')
          END
      END
    )
    WHERE event_type IN ('subagent.updated', 'turn-item.updated')
      AND CASE
        WHEN json_valid(payload_json) THEN
          CASE
            WHEN json_type(payload_json, '$.promptSequence') = 'integer'
              THEN json_extract(payload_json, '$.promptSequence')
          END
      END IS NOT NULL
  `;
});
