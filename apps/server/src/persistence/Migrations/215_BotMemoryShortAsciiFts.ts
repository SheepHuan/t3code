import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { computeMemoryCjkBigrams } from "../../assistant/botMemoryScoring.ts";

const BATCH_SIZE = 500;

/**
 * Backfills `bot_memories.cjk_bigrams` so existing rows also index 2-char engineering ASCII
 * tokens (`PR`, `CI`, `vp`, `R8`, `go`, etc.) in the `unicode61` FTS5 table via the existing
 * `bot_memories_cjk_fts_update` trigger.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  let lastRowid = 0;
  while (true) {
    const rows = yield* sql<{
      readonly rowid: number;
      readonly id: string;
      readonly summary: string;
      readonly detail: string;
      readonly cjk_bigrams: string | null;
    }>`
      SELECT rowid, id, summary, detail, cjk_bigrams
      FROM bot_memories
      WHERE rowid > ${lastRowid} AND status != 'deleted'
      ORDER BY rowid ASC
      LIMIT ${BATCH_SIZE}
    `;
    if (rows.length === 0) break;

    for (const row of rows) {
      lastRowid = Number(row.rowid);
      const nextBigrams = computeMemoryCjkBigrams(row.summary, row.detail);
      if (nextBigrams === row.cjk_bigrams) continue;
      yield* sql`
        UPDATE bot_memories
        SET cjk_bigrams = ${nextBigrams}
        WHERE id = ${row.id}
      `;
    }

    if (rows.length < BATCH_SIZE) break;
  }
});
