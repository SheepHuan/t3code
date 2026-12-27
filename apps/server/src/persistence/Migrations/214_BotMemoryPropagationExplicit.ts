import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE bot_memories
    ADD COLUMN propagation_explicit INTEGER NOT NULL DEFAULT 0
  `;
  // Conservatively protect pre-existing local-only rows whose original intent (default vs explicit) is unknown.
  yield* sql`
    UPDATE bot_memories
    SET propagation_explicit = 1
    WHERE propagation_policy = 'local-only'
  `;
});
