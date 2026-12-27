import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE bot_memories ADD COLUMN embedding_model TEXT`;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN embedding_dim INTEGER`;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN embedding_i8 BLOB`;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN embedding_scale REAL`;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN embedding_updated_at TEXT`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memories_embedding_model
    ON bot_memories(status, embedding_model)
  `;
});
