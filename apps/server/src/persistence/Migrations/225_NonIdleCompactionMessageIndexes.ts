import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { nonIdleCompactionPayloadCondition } from "../../orchestration-v2/idleCompactionMessage.ts";

// Latest user message reads skip idle compaction prompts. Keep both predicates aligned with
// latestUserMessage in ProjectionStore, which shares the same SQL condition.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_user_non_idle_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user' AND ${nonIdleCompactionPayloadCondition("payload_json")}
  `);
  // Migration 217's authored index lacks the idle compaction exclusion, so rebuild it in place.
  yield* sql.unsafe(`
    DROP INDEX IF EXISTS orchestration_v2_projection_messages_latest_authored_idx
  `);
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_authored_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.createdBy') = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      AND ${nonIdleCompactionPayloadCondition("payload_json")}
  `);
});
