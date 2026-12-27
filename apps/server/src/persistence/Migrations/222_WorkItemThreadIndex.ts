import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves work_items source/execution thread lookups without full-table json_each scans.
  yield* sql`
    CREATE TABLE IF NOT EXISTS work_item_threads (
      role TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE ON UPDATE CASCADE,
      PRIMARY KEY (role, thread_id, work_item_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_work_item_threads_work_item_id
    ON work_item_threads(work_item_id)
  `;

  yield* sql`
    INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
    SELECT DISTINCT 'source', json_extract(s.value, '$.threadId'), w.id
    FROM work_items AS w,
      json_each(
        CASE WHEN json_valid(w.item_json) THEN w.item_json ELSE '{}' END,
        '$.sources'
      ) AS s
    WHERE json_valid(w.item_json)
      AND json_type(w.item_json, '$.sources') = 'array'
      AND s.type = 'object'
      AND json_type(s.value, '$.threadId') = 'text'
      AND trim(json_extract(s.value, '$.threadId')) <> ''
  `;

  yield* sql`
    INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
    SELECT DISTINCT 'execution', json_extract(e.value, '$.threadId'), w.id
    FROM work_items AS w,
      json_each(
        CASE WHEN json_valid(w.item_json) THEN w.item_json ELSE '{}' END,
        '$.executions'
      ) AS e
    WHERE json_valid(w.item_json)
      AND json_type(w.item_json, '$.executions') = 'array'
      AND e.type = 'object'
      AND json_type(e.value, '$.threadId') = 'text'
      AND trim(json_extract(e.value, '$.threadId')) <> ''
  `;

  // Clears prior rows for NEW.id first so INSERT OR REPLACE stays in sync with recursive_triggers OFF.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS work_item_threads_ai
    AFTER INSERT ON work_items
    BEGIN
      DELETE FROM work_item_threads WHERE work_item_id = NEW.id;

      INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
      SELECT DISTINCT 'source', json_extract(s.value, '$.threadId'), NEW.id
      FROM json_each(
        CASE WHEN json_valid(NEW.item_json) THEN NEW.item_json ELSE '{}' END,
        '$.sources'
      ) AS s
      WHERE json_valid(NEW.item_json)
        AND json_type(NEW.item_json, '$.sources') = 'array'
        AND s.type = 'object'
        AND json_type(s.value, '$.threadId') = 'text'
        AND trim(json_extract(s.value, '$.threadId')) <> '';

      INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
      SELECT DISTINCT 'execution', json_extract(e.value, '$.threadId'), NEW.id
      FROM json_each(
        CASE WHEN json_valid(NEW.item_json) THEN NEW.item_json ELSE '{}' END,
        '$.executions'
      ) AS e
      WHERE json_valid(NEW.item_json)
        AND json_type(NEW.item_json, '$.executions') = 'array'
        AND e.type = 'object'
        AND json_type(e.value, '$.threadId') = 'text'
        AND trim(json_extract(e.value, '$.threadId')) <> '';
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS work_item_threads_au
    AFTER UPDATE OF id, item_json ON work_items
    BEGIN
      DELETE FROM work_item_threads WHERE work_item_id IN (OLD.id, NEW.id);

      INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
      SELECT DISTINCT 'source', json_extract(s.value, '$.threadId'), NEW.id
      FROM json_each(
        CASE WHEN json_valid(NEW.item_json) THEN NEW.item_json ELSE '{}' END,
        '$.sources'
      ) AS s
      WHERE json_valid(NEW.item_json)
        AND json_type(NEW.item_json, '$.sources') = 'array'
        AND s.type = 'object'
        AND json_type(s.value, '$.threadId') = 'text'
        AND trim(json_extract(s.value, '$.threadId')) <> '';

      INSERT OR IGNORE INTO work_item_threads (role, thread_id, work_item_id)
      SELECT DISTINCT 'execution', json_extract(e.value, '$.threadId'), NEW.id
      FROM json_each(
        CASE WHEN json_valid(NEW.item_json) THEN NEW.item_json ELSE '{}' END,
        '$.executions'
      ) AS e
      WHERE json_valid(NEW.item_json)
        AND json_type(NEW.item_json, '$.executions') = 'array'
        AND e.type = 'object'
        AND json_type(e.value, '$.threadId') = 'text'
        AND trim(json_extract(e.value, '$.threadId')) <> '';
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS work_item_threads_ad
    AFTER DELETE ON work_items
    BEGIN
      DELETE FROM work_item_threads WHERE work_item_id = OLD.id;
    END
  `;
});
