import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts";

const IDLE_COMPACTION_SQL_TEXT = `'${IDLE_COMPACTION_TEXT.replaceAll("'", "''")}'`;

// Mirrors isIdleCompactionMessage in ProjectionStore, including JavaScript trim whitespace.
// Migration 225 indexes this exact expression, so the CASE guard must stay outermost to keep
// damaged payloads from reaching json_extract.
export const idleCompactionPayloadCondition = (payload: string) =>
  `CASE WHEN json_valid(${payload}) THEN
    lower(trim(json_extract(${payload}, '$.text'),
      char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
        8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
    )) = ${IDLE_COMPACTION_SQL_TEXT}
    AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
    AND (
      json_extract(${payload}, '$.idleCompaction') IS NOT NULL
      OR (
        json_extract(${payload}, '$.createdBy') = 'agent'
        AND json_extract(${payload}, '$.creationSource') = 'server'
      )
    )
  ELSE 0 END`;

export const nonIdleCompactionPayloadCondition = (payload: string) =>
  `(${idleCompactionPayloadCondition(payload)}) = 0`;
