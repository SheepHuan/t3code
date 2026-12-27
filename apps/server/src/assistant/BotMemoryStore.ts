import {
  BotMemoryError,
  BotMemoryId,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryPropagationPolicy,
  type BotMemoryScopeCounts,
  type BotMemoryScopeKind,
  type BotMemoryStatus,
  type BotMemoryTrust,
  EnvironmentId,
  IsoDateTime,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  buildFts5OrQuery,
  computeMemoryCjkBigrams,
  tokenizeMemoryQuery,
} from "./botMemoryScoring.ts";
import type { StoredMemoryEmbedding } from "./botMemoryVector.ts";

const MAX_RECALL_LOG_ROWS = 500;
const MemoryIdListJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeMemoryIdListJson = Schema.encodeSync(MemoryIdListJson);
const decodeMemoryIdListJson = Schema.decodeUnknownOption(MemoryIdListJson);

export interface BotMemoryScopeSelector {
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
}

export interface BotMemoryInsertRow {
  readonly id: BotMemoryId;
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
  readonly kind: BotMemoryKind;
  readonly summary: string;
  readonly detail: string;
  readonly pinned: boolean;
  readonly status: BotMemoryStatus;
  readonly supersededBy: BotMemoryId | null;
  readonly trust: BotMemoryTrust;
  readonly confidence: number;
  readonly sourceThreadId: ThreadId | null;
  readonly sourceRunId: RunId | null;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly propagationPolicy: BotMemoryPropagationPolicy;
  readonly hlcPhysicalMs: number;
  readonly hlcLogical: number;
  readonly hlcEnvironmentId: EnvironmentId;
  readonly nowIso: IsoDateTime;
}

export interface BotMemoryUpdatePatch {
  readonly scopeKind?: BotMemoryScopeKind | undefined;
  readonly scopeKey?: string | undefined;
  readonly kind?: BotMemoryKind | undefined;
  readonly summary?: string | undefined;
  readonly detail?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly status?: BotMemoryStatus | undefined;
  readonly supersededBy?: BotMemoryId | null | undefined;
  readonly confidence?: number | undefined;
  readonly propagationPolicy?: BotMemoryPropagationPolicy | undefined;
  readonly hlcPhysicalMs: number;
  readonly hlcLogical: number;
  readonly hlcEnvironmentId: EnvironmentId;
  readonly nowIso: IsoDateTime;
  readonly deletedAt?: IsoDateTime | null | undefined;
}

export interface BotMemoryMeta {
  readonly legacyImportedAt: IsoDateTime | null;
  readonly lastDreamAt: IsoDateTime | null;
  readonly lastCaptureAt: IsoDateTime | null;
}

export interface BotMemoryFtsCandidate {
  readonly item: BotMemoryItem;
  readonly ftsRankNormalized: number;
}

interface BotMemoryRow {
  readonly id: string;
  readonly scope_kind: string;
  readonly scope_key: string;
  readonly kind: string;
  readonly summary: string;
  readonly detail: string;
  readonly pinned: number;
  readonly status: string;
  readonly superseded_by: string | null;
  readonly trust: string;
  readonly confidence: number;
  readonly recall_count: number;
  readonly helpful_count: number;
  readonly contradicted_count: number;
  readonly last_recalled_at: string | null;
  readonly source_thread_id: string | null;
  readonly source_run_id: string | null;
  readonly source_environment_id: string;
  readonly propagation_policy: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
  readonly embedding_i8: Uint8Array | Buffer | ArrayBuffer | null;
  readonly embedding_scale: number | null;
  readonly embedding_updated_at: string | null;
}

function rowToEmbedding(row: BotMemoryRow): StoredMemoryEmbedding | null {
  if (
    row.embedding_model === null ||
    row.embedding_model.length === 0 ||
    row.embedding_dim === null ||
    !Number.isInteger(row.embedding_dim) ||
    row.embedding_dim <= 0 ||
    row.embedding_scale === null ||
    !Number.isFinite(row.embedding_scale) ||
    row.embedding_scale <= 0 ||
    row.embedding_i8 === null
  ) {
    return null;
  }
  const raw = row.embedding_i8;
  const bytes =
    raw instanceof Uint8Array
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : null;
  if (bytes === null || bytes.byteLength !== row.embedding_dim) {
    return null;
  }
  return {
    model: row.embedding_model,
    dim: row.embedding_dim,
    bytes,
    scale: row.embedding_scale,
  };
}

function rowToItem(row: BotMemoryRow): BotMemoryItem {
  return {
    id: BotMemoryId.make(row.id),
    scopeKind: row.scope_kind as BotMemoryScopeKind,
    scopeKey: row.scope_key,
    kind: row.kind as BotMemoryKind,
    summary: row.summary,
    detail: row.detail,
    pinned: row.pinned !== 0,
    status: row.status as BotMemoryStatus,
    supersededBy: row.superseded_by === null ? null : BotMemoryId.make(row.superseded_by),
    trust: row.trust as BotMemoryTrust,
    confidence: row.confidence,
    recallCount: row.recall_count,
    helpfulCount: row.helpful_count,
    contradictedCount: row.contradicted_count,
    lastRecalledAt: row.last_recalled_at === null ? null : IsoDateTime.make(row.last_recalled_at),
    sourceThreadId: row.source_thread_id === null ? null : ThreadId.make(row.source_thread_id),
    sourceRunId: row.source_run_id === null ? null : RunId.make(row.source_run_id),
    sourceEnvironmentId: EnvironmentId.make(row.source_environment_id),
    propagationPolicy: row.propagation_policy as BotMemoryPropagationPolicy,
    createdAt: IsoDateTime.make(row.created_at),
    updatedAt: IsoDateTime.make(row.updated_at),
    deletedAt: row.deleted_at === null ? null : IsoDateTime.make(row.deleted_at),
  };
}

export class BotMemoryStore extends Context.Service<
  BotMemoryStore,
  {
    readonly getById: (id: BotMemoryId) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly getByIds: (
      ids: ReadonlyArray<BotMemoryId>,
    ) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly list: (input: {
      readonly scopeKind?: BotMemoryScopeKind | undefined;
      readonly scopeKey?: string | undefined;
      readonly kind?: BotMemoryKind | undefined;
      readonly status?: BotMemoryStatus | undefined;
      readonly includeInactive?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listPinned: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listActiveInScopes: (input: {
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly listActiveEmbeddingsInScopes: (input: {
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<
      ReadonlyArray<{
        readonly item: BotMemoryItem;
        readonly embedding: StoredMemoryEmbedding | null;
      }>,
      BotMemoryError
    >;
    readonly updateEmbedding: (input: {
      readonly id: BotMemoryId;
      readonly model: string;
      readonly dim: number;
      readonly bytes: Uint8Array;
      readonly scale: number;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly clearAllEmbeddings: () => Effect.Effect<number, BotMemoryError>;
    readonly listNeedingEmbedding: (input: {
      readonly activeModelId: string;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryItem>, BotMemoryError>;
    readonly countIndexedForModel: (activeModelId: string) => Effect.Effect<number, BotMemoryError>;
    readonly searchFtsCandidates: (input: {
      readonly query: string;
      readonly scopes: ReadonlyArray<BotMemoryScopeSelector>;
      readonly kinds?: ReadonlyArray<BotMemoryKind> | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotMemoryFtsCandidate>, BotMemoryError>;
    readonly getScopeCounts: () => Effect.Effect<
      {
        readonly scopeCounts: BotMemoryScopeCounts;
        readonly totalActive: number;
        readonly pinnedCount: number;
      },
      BotMemoryError
    >;
    readonly insert: (row: BotMemoryInsertRow) => Effect.Effect<BotMemoryItem, BotMemoryError>;
    readonly update: (
      id: BotMemoryId,
      patch: BotMemoryUpdatePatch,
    ) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly markSuperseded: (input: {
      readonly oldId: BotMemoryId;
      readonly newId: BotMemoryId;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly softDelete: (input: {
      readonly id: BotMemoryId;
      readonly nowIso: IsoDateTime;
      readonly hlcPhysicalMs: number;
      readonly hlcEnvironmentId: EnvironmentId;
    }) => Effect.Effect<boolean, BotMemoryError>;
    readonly recordRecall: (input: {
      readonly logId: string;
      readonly threadId: ThreadId;
      readonly memoryIds: ReadonlyArray<BotMemoryId>;
      readonly channel: string;
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<void, BotMemoryError>;
    readonly getRecentRecalledMemoryIds: (
      threadId: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<BotMemoryId>, BotMemoryError>;
    readonly applyFeedback: (input: {
      readonly ids: ReadonlyArray<BotMemoryId>;
      readonly outcome: "helpful" | "contradicted";
      readonly nowIso: IsoDateTime;
    }) => Effect.Effect<number, BotMemoryError>;
    readonly getMeta: () => Effect.Effect<BotMemoryMeta, BotMemoryError>;
    readonly updateMeta: (patch: {
      readonly legacyImportedAt?: IsoDateTime | undefined;
      readonly lastDreamAt?: IsoDateTime | undefined;
      readonly lastCaptureAt?: IsoDateTime | undefined;
    }) => Effect.Effect<void, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const ioError = (cause: unknown) => new BotMemoryError({ reason: "io_failed", cause });

  const hasVirtualTable = (name: string) =>
    sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const getById: BotMemoryStore["Service"]["getById"] = Effect.fn("BotMemoryStore.getById")(
    function* (id) {
      const rows = yield* sql<BotMemoryRow>`
        SELECT * FROM bot_memories WHERE id = ${id} LIMIT 1
      `.pipe(Effect.mapError(ioError));
      return rows[0] === undefined ? null : rowToItem(rows[0]);
    },
  );

  const getByIds: BotMemoryStore["Service"]["getByIds"] = Effect.fn("BotMemoryStore.getByIds")(
    function* (ids) {
      if (ids.length === 0) return [];
      const rows = yield* sql<BotMemoryRow>`
        SELECT * FROM bot_memories WHERE ${sql.in("id", ids)}
      `.pipe(Effect.mapError(ioError));
      const byId = new Map(rows.map((row) => [row.id, rowToItem(row)] as const));
      const ordered: Array<BotMemoryItem> = [];
      for (const id of ids) {
        const item = byId.get(id);
        if (item !== undefined) ordered.push(item);
      }
      return ordered;
    },
  );

  const list: BotMemoryStore["Service"]["list"] = Effect.fn("BotMemoryStore.list")(
    function* (input) {
      const limit = input.limit ?? 100;
      const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status != 'deleted'
        ${input.scopeKind !== undefined ? sql`AND scope_kind = ${input.scopeKind}` : sql``}
        ${input.scopeKey !== undefined ? sql`AND scope_key = ${input.scopeKey}` : sql``}
        ${input.kind !== undefined ? sql`AND kind = ${input.kind}` : sql``}
        ${
          input.status !== undefined
            ? sql`AND status = ${input.status}`
            : input.includeInactive === true
              ? sql``
              : sql`AND status IN ('active', 'paused')`
        }
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
      return rows.map(rowToItem);
    },
  );

  const listPinned: BotMemoryStore["Service"]["listPinned"] = Effect.fn(
    "BotMemoryStore.listPinned",
  )(function* (limit) {
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active' AND pinned = 1
      ORDER BY updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return rows.map(rowToItem);
  });

  const filterMatchingRows = (
    rows: ReadonlyArray<BotMemoryRow>,
    scopes: ReadonlyArray<BotMemoryScopeSelector>,
    kinds?: ReadonlyArray<BotMemoryKind>,
  ): ReadonlyArray<BotMemoryRow> => {
    const scopeKeys = new Set(scopes.map((s) => `${s.scopeKind}\0${s.scopeKey}`));
    const kindSet = kinds !== undefined && kinds.length > 0 ? new Set(kinds) : null;
    const matched: Array<BotMemoryRow> = [];
    for (const row of rows) {
      if (row.status !== "active") continue;
      if (scopeKeys.size > 0 && !scopeKeys.has(`${row.scope_kind}\0${row.scope_key}`)) continue;
      if (kindSet !== null && !kindSet.has(row.kind as BotMemoryKind)) continue;
      matched.push(row);
    }
    return matched;
  };

  const filterRowsByScopesAndKinds = (
    rows: ReadonlyArray<BotMemoryRow>,
    scopes: ReadonlyArray<BotMemoryScopeSelector>,
    kinds?: ReadonlyArray<BotMemoryKind>,
  ): ReadonlyArray<BotMemoryItem> => filterMatchingRows(rows, scopes, kinds).map(rowToItem);

  const listActiveInScopes: BotMemoryStore["Service"]["listActiveInScopes"] = Effect.fn(
    "BotMemoryStore.listActiveInScopes",
  )(function* (input) {
    if (input.scopes.length === 0) return [];
    const limit = input.limit ?? 300;
    const scopeKeys = Array.from(new Set(input.scopes.map((s) => s.scopeKey)));
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active'
        AND ${sql.in("scope_key", scopeKeys)}
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return filterRowsByScopesAndKinds(rows, input.scopes, input.kinds);
  });

  const listActiveEmbeddingsInScopes: BotMemoryStore["Service"]["listActiveEmbeddingsInScopes"] =
    Effect.fn("BotMemoryStore.listActiveEmbeddingsInScopes")(function* (input) {
      if (input.scopes.length === 0) return [];
      const limit = input.limit ?? 500;
      const scopeKeys = Array.from(new Set(input.scopes.map((s) => s.scopeKey)));
      const rows = yield* sql<BotMemoryRow>`
        SELECT * FROM bot_memories
        WHERE status = 'active'
          AND ${sql.in("scope_key", scopeKeys)}
        ORDER BY pinned DESC, updated_at DESC
        LIMIT ${limit}
      `.pipe(Effect.mapError(ioError));
      return filterMatchingRows(rows, input.scopes, input.kinds).map((row) => ({
        item: rowToItem(row),
        embedding: rowToEmbedding(row),
      }));
    });

  const updateEmbedding: BotMemoryStore["Service"]["updateEmbedding"] = Effect.fn(
    "BotMemoryStore.updateEmbedding",
  )(function* (input) {
    yield* sql`
      UPDATE bot_memories
      SET embedding_model = ${input.model},
          embedding_dim = ${input.dim},
          embedding_i8 = ${input.bytes},
          embedding_scale = ${input.scale},
          embedding_updated_at = ${input.nowIso}
      WHERE id = ${input.id} AND status != 'deleted'
    `.pipe(Effect.mapError(ioError));
  });

  const clearAllEmbeddings: BotMemoryStore["Service"]["clearAllEmbeddings"] = Effect.fn(
    "BotMemoryStore.clearAllEmbeddings",
  )(function* () {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE bot_memories
            SET embedding_model = NULL,
                embedding_dim = NULL,
                embedding_i8 = NULL,
                embedding_scale = NULL,
                embedding_updated_at = NULL
            WHERE status != 'deleted'
              AND (
                embedding_model IS NOT NULL
                OR embedding_dim IS NOT NULL
                OR embedding_i8 IS NOT NULL
                OR embedding_scale IS NOT NULL
                OR embedding_updated_at IS NOT NULL
              )
          `;
          const rows = yield* sql<{ readonly cnt: number }>`SELECT changes() AS cnt`;
          return Number(rows[0]?.cnt ?? 0);
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const listNeedingEmbedding: BotMemoryStore["Service"]["listNeedingEmbedding"] = Effect.fn(
    "BotMemoryStore.listNeedingEmbedding",
  )(function* (input) {
    const limit = input.limit ?? 200;
    const rows = yield* sql<BotMemoryRow>`
      SELECT * FROM bot_memories
      WHERE status = 'active'
        AND (
          embedding_model IS NULL
          OR embedding_model != ${input.activeModelId}
          OR embedding_i8 IS NULL
        )
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ${limit}
    `.pipe(Effect.mapError(ioError));
    return rows.map(rowToItem);
  });

  const countIndexedForModel: BotMemoryStore["Service"]["countIndexedForModel"] = Effect.fn(
    "BotMemoryStore.countIndexedForModel",
  )(function* (activeModelId) {
    const rows = yield* sql<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt
      FROM bot_memories
      WHERE status = 'active'
        AND embedding_model = ${activeModelId}
        AND embedding_i8 IS NOT NULL
    `.pipe(Effect.mapError(ioError));
    return Number(rows[0]?.cnt ?? 0);
  });

  const searchFtsCandidates: BotMemoryStore["Service"]["searchFtsCandidates"] = Effect.fn(
    "BotMemoryStore.searchFtsCandidates",
  )(function* (input) {
    if (input.scopes.length === 0) return [];
    const terms = tokenizeMemoryQuery(input.query);
    const candidateLimit = Math.min(120, Math.max(20, (input.limit ?? 10) * 6));
    const scopeKeys = Array.from(new Set(input.scopes.map((s) => s.scopeKey)));

    const rankById = new Map<string, { readonly item: BotMemoryItem; rank: number }>();

    const ingestFtsRows = (rows: ReadonlyArray<BotMemoryRow & { readonly fts_rank: number }>) => {
      const filtered = filterRowsByScopesAndKinds(rows, input.scopes, input.kinds);
      const rankLookup = new Map(rows.map((r) => [r.id, r.fts_rank] as const));
      for (const item of filtered) {
        // SQLite FTS5 bm25() returns more-negative values for stronger matches.
        const rawRank = rankLookup.get(item.id) ?? 0;
        const normalized = 1 / (1 + Math.exp(rawRank * 0.25));
        const existing = rankById.get(item.id);
        if (existing === undefined || normalized > existing.rank) {
          rankById.set(item.id, { item, rank: normalized });
        }
      }
    };

    const trigramQuery = buildFts5OrQuery(terms.ftsTrigramTokens, 24);
    if (trigramQuery !== null && (yield* hasVirtualTable("bot_memories_fts"))) {
      const ftsRows = yield* sql<BotMemoryRow & { readonly fts_rank: number }>`
        SELECT m.*, bm25(bot_memories_fts) AS fts_rank
        FROM bot_memories_fts
        JOIN bot_memories AS m ON m.rowid = bot_memories_fts.rowid
        WHERE bot_memories_fts MATCH ${trigramQuery}
          AND m.status = 'active'
          AND ${sql.in("m.scope_key", scopeKeys)}
        ORDER BY fts_rank
        LIMIT ${candidateLimit}
      `.pipe(Effect.orElseSucceed(() => []));
      ingestFtsRows(ftsRows);
    }

    const cjkQuery = buildFts5OrQuery(terms.ftsCjkBigrams, 24);
    if (cjkQuery !== null && (yield* hasVirtualTable("bot_memories_cjk_fts"))) {
      const cjkRows = yield* sql<BotMemoryRow & { readonly fts_rank: number }>`
        SELECT m.*, bm25(bot_memories_cjk_fts) AS fts_rank
        FROM bot_memories_cjk_fts
        JOIN bot_memories AS m ON m.rowid = bot_memories_cjk_fts.rowid
        WHERE bot_memories_cjk_fts MATCH ${cjkQuery}
          AND m.status = 'active'
          AND ${sql.in("m.scope_key", scopeKeys)}
        ORDER BY fts_rank
        LIMIT ${candidateLimit}
      `.pipe(Effect.orElseSucceed(() => []));
      ingestFtsRows(cjkRows);
    }

    return Array.from(rankById.values()).map(({ item, rank }) => ({
      item,
      ftsRankNormalized: rank,
    }));
  });

  const getScopeCounts: BotMemoryStore["Service"]["getScopeCounts"] = Effect.fn(
    "BotMemoryStore.getScopeCounts",
  )(function* () {
    const rows = yield* sql<{
      readonly scope_kind: string;
      readonly cnt: number;
      readonly pinned_cnt: number;
    }>`
      SELECT scope_kind, COUNT(*) AS cnt, SUM(CASE WHEN pinned != 0 THEN 1 ELSE 0 END) AS pinned_cnt
      FROM bot_memories
      WHERE status = 'active'
      GROUP BY scope_kind
    `.pipe(Effect.mapError(ioError));

    let globalCount = 0;
    let tagCount = 0;
    let repoCount = 0;
    let envCount = 0;
    let pinnedCount = 0;

    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      pinnedCount += Number(row.pinned_cnt ?? 0);
      switch (row.scope_kind) {
        case "global":
          globalCount = count;
          break;
        case "tag":
          tagCount = count;
          break;
        case "repo":
          repoCount = count;
          break;
        case "env":
          envCount = count;
          break;
      }
    }

    return {
      scopeCounts: {
        global: globalCount,
        tag: tagCount,
        repo: repoCount,
        env: envCount,
      },
      totalActive: globalCount + tagCount + repoCount + envCount,
      pinnedCount,
    };
  });

  const insert: BotMemoryStore["Service"]["insert"] = Effect.fn("BotMemoryStore.insert")(
    function* (row) {
      const bigrams = computeMemoryCjkBigrams(row.summary, row.detail);
      yield* sql`
      INSERT INTO bot_memories (
        id, scope_kind, scope_key, kind, summary, detail, cjk_bigrams,
        pinned, status, superseded_by, trust, confidence,
        recall_count, helpful_count, contradicted_count, last_recalled_at,
        source_thread_id, source_run_id, source_environment_id,
        propagation_policy, hlc_physical_ms, hlc_logical, hlc_environment_id,
        created_at, updated_at, deleted_at
      ) VALUES (
        ${row.id}, ${row.scopeKind}, ${row.scopeKey}, ${row.kind}, ${row.summary}, ${row.detail}, ${bigrams},
        ${row.pinned ? 1 : 0}, ${row.status}, ${row.supersededBy}, ${row.trust}, ${row.confidence},
        0, 0, 0, NULL,
        ${row.sourceThreadId}, ${row.sourceRunId}, ${row.sourceEnvironmentId},
        ${row.propagationPolicy}, ${row.hlcPhysicalMs}, ${row.hlcLogical}, ${row.hlcEnvironmentId},
        ${row.nowIso}, ${row.nowIso}, NULL
      )
    `.pipe(Effect.mapError(ioError));

      const inserted = yield* getById(row.id);
      if (inserted === null) {
        return yield* new BotMemoryError({ reason: "io_failed" });
      }
      return inserted;
    },
  );

  const update: BotMemoryStore["Service"]["update"] = Effect.fn("BotMemoryStore.update")(
    function* (id, patch) {
      const existing = yield* getById(id);
      if (existing === null) return null;

      const nextScopeKind = patch.scopeKind ?? existing.scopeKind;
      const nextScopeKey = patch.scopeKey ?? existing.scopeKey;
      const nextKind = patch.kind ?? existing.kind;
      const nextSummary = patch.summary ?? existing.summary;
      const nextDetail = patch.detail ?? existing.detail;
      const nextPinned = patch.pinned ?? existing.pinned;
      const nextStatus = patch.status ?? existing.status;
      const nextSupersededBy =
        patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy;
      const nextConfidence = patch.confidence ?? existing.confidence;
      const nextPropagation = patch.propagationPolicy ?? existing.propagationPolicy;
      const nextDeletedAt = patch.deletedAt !== undefined ? patch.deletedAt : existing.deletedAt;
      const bigrams = computeMemoryCjkBigrams(nextSummary, nextDetail);
      const clearEmbedding = patch.summary !== undefined || patch.detail !== undefined;

      yield* sql`
      UPDATE bot_memories
      SET scope_kind = ${nextScopeKind},
          scope_key = ${nextScopeKey},
          kind = ${nextKind},
          summary = ${nextSummary},
          detail = ${nextDetail},
          cjk_bigrams = ${bigrams},
          pinned = ${nextPinned ? 1 : 0},
          status = ${nextStatus},
          superseded_by = ${nextSupersededBy},
          confidence = ${nextConfidence},
          propagation_policy = ${nextPropagation},
          hlc_physical_ms = ${patch.hlcPhysicalMs},
          hlc_logical = ${patch.hlcLogical},
          hlc_environment_id = ${patch.hlcEnvironmentId},
          updated_at = ${patch.nowIso},
          deleted_at = ${nextDeletedAt}${
            clearEmbedding
              ? sql`,
          embedding_model = NULL,
          embedding_dim = NULL,
          embedding_i8 = NULL,
          embedding_scale = NULL,
          embedding_updated_at = NULL`
              : sql``
          }
      WHERE id = ${id}
    `.pipe(Effect.mapError(ioError));

      return yield* getById(id);
    },
  );

  const markSuperseded: BotMemoryStore["Service"]["markSuperseded"] = Effect.fn(
    "BotMemoryStore.markSuperseded",
  )(function* (input) {
    yield* sql`
      UPDATE bot_memories
      SET status = 'superseded',
          superseded_by = ${input.newId},
          pinned = 0,
          hlc_physical_ms = ${input.hlcPhysicalMs},
          hlc_environment_id = ${input.hlcEnvironmentId},
          updated_at = ${input.nowIso}
      WHERE id = ${input.oldId} AND status IN ('active', 'paused')
    `.pipe(Effect.mapError(ioError));
  });

  const softDelete: BotMemoryStore["Service"]["softDelete"] = Effect.fn(
    "BotMemoryStore.softDelete",
  )(function* (input) {
    const existing = yield* getById(input.id);
    if (existing === null || existing.status === "deleted") return false;
    yield* sql`
      UPDATE bot_memories
      SET status = 'deleted',
          pinned = 0,
          deleted_at = ${input.nowIso},
          hlc_physical_ms = ${input.hlcPhysicalMs},
          hlc_environment_id = ${input.hlcEnvironmentId},
          updated_at = ${input.nowIso}
      WHERE id = ${input.id}
    `.pipe(Effect.mapError(ioError));
    return true;
  });

  const recordRecall: BotMemoryStore["Service"]["recordRecall"] = Effect.fn(
    "BotMemoryStore.recordRecall",
  )(function* (input) {
    if (input.memoryIds.length === 0) return;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
          UPDATE bot_memories
          SET recall_count = recall_count + 1,
              last_recalled_at = ${input.nowIso}
          WHERE ${sql.in("id", input.memoryIds)}
        `;
          yield* sql`
          INSERT INTO bot_memory_recall_log (id, thread_id, memory_ids_json, channel, created_at)
          VALUES (
            ${input.logId},
            ${input.threadId},
            ${encodeMemoryIdListJson(input.memoryIds)},
            ${input.channel},
            ${input.nowIso}
          )
        `;
          yield* sql`
          DELETE FROM bot_memory_recall_log
          WHERE id NOT IN (
            SELECT id FROM bot_memory_recall_log
            ORDER BY created_at DESC
            LIMIT ${MAX_RECALL_LOG_ROWS}
          )
        `;
        }),
      )
      .pipe(Effect.mapError(ioError));
  });

  const getRecentRecalledMemoryIds: BotMemoryStore["Service"]["getRecentRecalledMemoryIds"] =
    Effect.fn("BotMemoryStore.getRecentRecalledMemoryIds")(function* (threadId, limit) {
      const rows = yield* sql<{ readonly memory_ids_json: string }>`
        SELECT memory_ids_json
        FROM bot_memory_recall_log
        WHERE thread_id = ${threadId}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `.pipe(Effect.mapError(ioError));
      const ids = new Set<BotMemoryId>();
      for (const row of rows) {
        const parsed = decodeMemoryIdListJson(row.memory_ids_json);
        if (Option.isSome(parsed)) {
          for (const entry of parsed.value) {
            if (entry.trim().length > 0) {
              ids.add(BotMemoryId.make(entry));
            }
          }
        }
      }
      return [...ids];
    });

  const applyFeedback: BotMemoryStore["Service"]["applyFeedback"] = Effect.fn(
    "BotMemoryStore.applyFeedback",
  )(function* (input) {
    if (input.ids.length === 0) return 0;
    const existing = yield* getByIds(input.ids);
    let updated = 0;
    for (const item of existing) {
      if (item.status !== "active") continue;
      if (input.outcome === "helpful") {
        const nextConfidence = Math.min(1, Math.round((item.confidence + 0.04) * 100) / 100);
        yield* sql`
          UPDATE bot_memories
          SET helpful_count = helpful_count + 1,
              confidence = ${nextConfidence},
              updated_at = ${input.nowIso}
          WHERE id = ${item.id}
        `.pipe(Effect.mapError(ioError));
      } else {
        const nextContradicted = item.contradictedCount + 1;
        const nextConfidence = Math.max(0.1, Math.round((item.confidence - 0.18) * 100) / 100);
        // Auto-pause repeatedly contradicted unverified bot observations so bad assumptions stop firing.
        const shouldPause = item.trust === "bot_observed" && nextContradicted >= 3;
        yield* sql`
          UPDATE bot_memories
          SET contradicted_count = ${nextContradicted},
              confidence = ${nextConfidence},
              status = ${shouldPause ? "paused" : item.status},
              pinned = ${shouldPause ? 0 : item.pinned ? 1 : 0},
              updated_at = ${input.nowIso}
          WHERE id = ${item.id}
        `.pipe(Effect.mapError(ioError));
      }
      updated += 1;
    }
    return updated;
  });

  const getMeta: BotMemoryStore["Service"]["getMeta"] = Effect.fn("BotMemoryStore.getMeta")(
    function* () {
      const rows = yield* sql<{
        readonly legacy_imported_at: string | null;
        readonly last_dream_at: string | null;
        readonly last_capture_at: string | null;
      }>`
        SELECT legacy_imported_at, last_dream_at, last_capture_at
        FROM bot_memory_meta
        WHERE id = 1
        LIMIT 1
      `.pipe(Effect.mapError(ioError));
      const row = rows[0];
      return {
        legacyImportedAt:
          row?.legacy_imported_at == null ? null : IsoDateTime.make(row.legacy_imported_at),
        lastDreamAt: row?.last_dream_at == null ? null : IsoDateTime.make(row.last_dream_at),
        lastCaptureAt: row?.last_capture_at == null ? null : IsoDateTime.make(row.last_capture_at),
      };
    },
  );

  const updateMeta: BotMemoryStore["Service"]["updateMeta"] = Effect.fn(
    "BotMemoryStore.updateMeta",
  )(function* (patch) {
    yield* sql`INSERT OR IGNORE INTO bot_memory_meta (id) VALUES (1)`;
    if (patch.legacyImportedAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET legacy_imported_at = ${patch.legacyImportedAt} WHERE id = 1
        `;
    }
    if (patch.lastDreamAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET last_dream_at = ${patch.lastDreamAt} WHERE id = 1
        `;
    }
    if (patch.lastCaptureAt !== undefined) {
      yield* sql`
          UPDATE bot_memory_meta SET last_capture_at = ${patch.lastCaptureAt} WHERE id = 1
        `;
    }
  }, Effect.mapError(ioError));

  return BotMemoryStore.of({
    getById,
    getByIds,
    list,
    listPinned,
    listActiveInScopes,
    listActiveEmbeddingsInScopes,
    updateEmbedding,
    clearAllEmbeddings,
    listNeedingEmbedding,
    countIndexedForModel,
    searchFtsCandidates,
    getScopeCounts,
    insert,
    update,
    markSuperseded,
    softDelete,
    recordRecall,
    getRecentRecalledMemoryIds,
    applyFeedback,
    getMeta,
    updateMeta,
  });
});

export const layer = Layer.effect(BotMemoryStore, make);
