import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Cross-project delegated subagents (and their nested/native descendants) once copied an ancestor's
// projectWorkspaceRoot and workspaceConfiguration onto the child thread. Repair unbound rows while
// preserving bound multi-repo workspaces and legitimately moved project roots.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    WITH RECURSIVE lineage_walk(origin_id, origin_project_id, origin_root, current_id, depth) AS (
      SELECT
        t.thread_id,
        t.project_id,
        json_extract(t.payload_json, '$.projectWorkspaceRoot'),
        json_extract(t.payload_json, '$.lineage.parentThreadId'),
        1
      FROM orchestration_v2_projection_threads AS t
      JOIN projection_projects AS tp
        ON tp.project_id = t.project_id
      WHERE json_valid(t.payload_json)
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND json_type(t.payload_json, '$.workspace') IS NULL
        AND json_type(t.payload_json, '$.lineage.parentThreadId') = 'text'
        AND json_type(t.payload_json, '$.projectWorkspaceRoot') = 'text'
        AND tp.workspace_root IS NOT NULL
        AND trim(tp.workspace_root) != ''
        AND json_extract(t.payload_json, '$.projectWorkspaceRoot') != tp.workspace_root
      UNION ALL
      SELECT
        w.origin_id,
        w.origin_project_id,
        w.origin_root,
        CASE
          WHEN json_valid(cur.payload_json)
            AND json_type(cur.payload_json, '$.lineage.parentThreadId') = 'text'
          THEN json_extract(cur.payload_json, '$.lineage.parentThreadId')
          ELSE NULL
        END,
        w.depth + 1
      FROM lineage_walk AS w
      JOIN orchestration_v2_projection_threads AS cur
        ON cur.thread_id = w.current_id
      WHERE w.depth < 32
        AND w.current_id IS NOT NULL
        AND cur.project_id = w.origin_project_id
    ),
    corrupted(thread_id) AS (
      SELECT DISTINCT w.origin_id
      FROM lineage_walk AS w
      JOIN orchestration_v2_projection_threads AS ancestor
        ON ancestor.thread_id = w.current_id
      LEFT JOIN projection_projects AS ap
        ON ap.project_id = ancestor.project_id
      WHERE ancestor.project_id != w.origin_project_id
        AND (
          (
            json_valid(ancestor.payload_json)
            AND json_extract(ancestor.payload_json, '$.projectWorkspaceRoot') = w.origin_root
          )
          OR ap.workspace_root = w.origin_root
        )
    )
    UPDATE orchestration_v2_projection_threads
    SET payload_json = CASE
      WHEN (
        SELECT CASE WHEN json_valid(tp.workspace_config_json) THEN json_type(tp.workspace_config_json) END
        FROM projection_projects AS tp
        WHERE tp.project_id = orchestration_v2_projection_threads.project_id
      ) = 'object'
      THEN json_set(
        payload_json,
        '$.projectWorkspaceRoot',
        (
          SELECT tp.workspace_root
          FROM projection_projects AS tp
          WHERE tp.project_id = orchestration_v2_projection_threads.project_id
        ),
        '$.workspaceConfiguration',
        json((
          SELECT tp.workspace_config_json
          FROM projection_projects AS tp
          WHERE tp.project_id = orchestration_v2_projection_threads.project_id
        ))
      )
      ELSE json_remove(
        json_set(
          payload_json,
          '$.projectWorkspaceRoot',
          (
            SELECT tp.workspace_root
            FROM projection_projects AS tp
            WHERE tp.project_id = orchestration_v2_projection_threads.project_id
          )
        ),
        '$.workspaceConfiguration'
      )
    END
    WHERE thread_id IN (SELECT thread_id FROM corrupted)
  `;
});
