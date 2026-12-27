import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Structured SQLite store for scoped Bot memories (`global`, `tag`, `repo`, `env`),
 * paired with FTS5 trigram + CJK bigram search indexes and bounded recall logs.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_memories (
      id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      cjk_bigrams TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by TEXT,
      trust TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      recall_count INTEGER NOT NULL DEFAULT 0,
      helpful_count INTEGER NOT NULL DEFAULT 0,
      contradicted_count INTEGER NOT NULL DEFAULT 0,
      last_recalled_at TEXT,
      source_thread_id TEXT,
      source_run_id TEXT,
      source_environment_id TEXT NOT NULL,
      propagation_policy TEXT NOT NULL DEFAULT 'local-only',
      hlc_physical_ms INTEGER NOT NULL,
      hlc_logical INTEGER NOT NULL DEFAULT 0,
      hlc_environment_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memories_scope_status
    ON bot_memories (scope_kind, scope_key, status, updated_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memories_pinned
    ON bot_memories (status, pinned DESC, updated_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memories_source_thread
    ON bot_memories (source_thread_id)
    WHERE source_thread_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_memory_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      legacy_imported_at TEXT,
      last_dream_at TEXT,
      last_capture_at TEXT
    )
  `;

  yield* sql`
    INSERT OR IGNORE INTO bot_memory_meta (id) VALUES (1)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_memory_recall_log (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      memory_ids_json TEXT NOT NULL,
      channel TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memory_recall_log_thread_created
    ON bot_memory_recall_log (thread_id, created_at DESC)
  `;

  // Older SQLite builds without FTS5 trigram / contentless_delete gracefully degrade to in-memory scoring.
  const ftsCreated = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS bot_memories_fts USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Bot memory FTS5 trigram index unavailable; search will scan scoped memories.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );

  if (ftsCreated) {
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_fts_insert`;
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_fts_update`;
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_fts_delete`;
    yield* sql`
      CREATE TRIGGER bot_memories_fts_insert
      AFTER INSERT ON bot_memories
      WHEN new.status = 'active'
      BEGIN
        INSERT INTO bot_memories_fts (rowid, text)
        VALUES (new.rowid, new.summary || ' ' || new.detail);
      END
    `;
    yield* sql`
      CREATE TRIGGER bot_memories_fts_update
      AFTER UPDATE ON bot_memories
      WHEN old.status = 'active' OR new.status = 'active'
      BEGIN
        DELETE FROM bot_memories_fts WHERE rowid = old.rowid AND old.status = 'active';
        INSERT INTO bot_memories_fts (rowid, text)
        SELECT new.rowid, new.summary || ' ' || new.detail
        WHERE new.status = 'active';
      END
    `;
    yield* sql`
      CREATE TRIGGER bot_memories_fts_delete
      AFTER DELETE ON bot_memories
      WHEN old.status = 'active'
      BEGIN
        DELETE FROM bot_memories_fts WHERE rowid = old.rowid;
      END
    `;
  }

  const cjkCreated = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS bot_memories_cjk_fts USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Bot memory FTS5 CJK index unavailable; two-character CJK searches will scan scoped memories.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );

  if (cjkCreated) {
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_cjk_fts_insert`;
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_cjk_fts_update`;
    yield* sql`DROP TRIGGER IF EXISTS bot_memories_cjk_fts_delete`;
    yield* sql`
      CREATE TRIGGER bot_memories_cjk_fts_insert
      AFTER INSERT ON bot_memories
      WHEN new.status = 'active' AND new.cjk_bigrams IS NOT NULL
      BEGIN
        INSERT INTO bot_memories_cjk_fts (rowid, text)
        VALUES (new.rowid, new.cjk_bigrams);
      END
    `;
    yield* sql`
      CREATE TRIGGER bot_memories_cjk_fts_update
      AFTER UPDATE ON bot_memories
      WHEN (old.status = 'active' AND old.cjk_bigrams IS NOT NULL)
        OR (new.status = 'active' AND new.cjk_bigrams IS NOT NULL)
      BEGIN
        DELETE FROM bot_memories_cjk_fts
        WHERE rowid = old.rowid AND old.status = 'active' AND old.cjk_bigrams IS NOT NULL;
        INSERT INTO bot_memories_cjk_fts (rowid, text)
        SELECT new.rowid, new.cjk_bigrams
        WHERE new.status = 'active' AND new.cjk_bigrams IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER bot_memories_cjk_fts_delete
      AFTER DELETE ON bot_memories
      WHEN old.status = 'active' AND old.cjk_bigrams IS NOT NULL
      BEGIN
        DELETE FROM bot_memories_cjk_fts WHERE rowid = old.rowid;
      END
    `;
  }
});
