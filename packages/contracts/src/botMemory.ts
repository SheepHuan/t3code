import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { TagId } from "./tags.ts";

export const BOT_MEMORY_SUMMARY_MAX_CHARS = 200;
export const BOT_MEMORY_DETAIL_MAX_CHARS = 800;
export const BOT_MEMORY_MAX_PINNED = 5;
export const BOT_MEMORY_PINNED_BUDGET_CHARS = 1_000;
export const BOT_MEMORY_SEARCH_DEFAULT_LIMIT = 5;
export const BOT_MEMORY_SEARCH_MAX_LIMIT = 20;
export const BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE = 0.22;
export const BOT_MEMORY_HANDOFF_MAX_ITEMS = 4;
export const BOT_MEMORY_HANDOFF_MAX_CHARS = 1_200;
export const BOT_MEMORY_AUTO_HANDOFF_MAX_ITEMS = 3;
export const BOT_MEMORY_AUTO_HANDOFF_MAX_CHARS = 1_000;
export const BOT_MEMORY_AUTO_HANDOFF_MIN_SCORE = 0.42;
export const BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE = 2.5;
export const BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE = 0.8;
export const BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES = 4;

export const BOT_MEMORY_EMBEDDING_MODES = ["off", "local_onnx", "openai_compatible"] as const;
export const BotMemoryEmbeddingMode = Schema.Literals(BOT_MEMORY_EMBEDDING_MODES);
export type BotMemoryEmbeddingMode = typeof BotMemoryEmbeddingMode.Type;

export const DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL = "Xenova/multilingual-e5-small";
export const DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL = "text-embedding-3-small";

/**
 * Resolves the canonical persisted `embedding_model` identifier shared across server, Web, and Mobile.
 */
export function resolveBotMemoryEmbeddingModelId(settings: {
  readonly mode: BotMemoryEmbeddingMode;
  readonly localModelId: string;
  readonly apiBaseUrl: string;
  readonly apiModel: string;
}): string | null {
  if (settings.mode === "off") return null;
  if (settings.mode === "local_onnx") {
    const rawModel = settings.localModelId.trim() || DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL;
    return `local_onnx:${rawModel}`;
  }
  const normalizedBaseUrl = (
    settings.apiBaseUrl.trim() || DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL
  ).replace(/\/+$/, "");
  const rawModel = settings.apiModel.trim() || DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL;
  return `openai_compatible:${normalizedBaseUrl}|${rawModel}`;
}

export const BotMemoryEmbeddingState = Schema.Literals([
  "disabled",
  "idle",
  "downloading",
  "indexing",
  "ready",
  "error",
]);
export type BotMemoryEmbeddingState = typeof BotMemoryEmbeddingState.Type;

export const BotMemoryEmbeddingStatus = Schema.Struct({
  mode: BotMemoryEmbeddingMode,
  modelId: Schema.NullOr(Schema.String),
  state: BotMemoryEmbeddingState,
  indexedCount: NonNegativeInt,
  totalActive: NonNegativeInt,
  pendingCount: NonNegativeInt,
  lastError: Schema.NullOr(Schema.String),
});
export type BotMemoryEmbeddingStatus = typeof BotMemoryEmbeddingStatus.Type;

export const BotMemorySearchGateMode = Schema.Literals(["router", "auto"]);
export type BotMemorySearchGateMode = typeof BotMemorySearchGateMode.Type;

export const BotMemoryId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("BotMemoryId"),
);
export type BotMemoryId = typeof BotMemoryId.Type;

const BOT_MEMORY_SCOPE_KINDS = ["global", "tag", "repo", "env"] as const;
export const BotMemoryScopeKind = Schema.Literals(BOT_MEMORY_SCOPE_KINDS);
export type BotMemoryScopeKind = typeof BotMemoryScopeKind.Type;

export const BOT_MEMORY_KINDS = ["preference", "fact", "lesson", "episode"] as const;
export const BotMemoryKind = Schema.Literals(BOT_MEMORY_KINDS);
export type BotMemoryKind = typeof BotMemoryKind.Type;

const BOT_MEMORY_STATUSES = ["active", "paused", "superseded", "archived", "deleted"] as const;
export const BotMemoryStatus = Schema.Literals(BOT_MEMORY_STATUSES);
export type BotMemoryStatus = typeof BotMemoryStatus.Type;

const BOT_MEMORY_TRUSTS = [
  "user_explicit",
  "user_correction",
  "lane_outcome",
  "bot_observed",
] as const;
export const BotMemoryTrust = Schema.Literals(BOT_MEMORY_TRUSTS);
export type BotMemoryTrust = typeof BotMemoryTrust.Type;

const BOT_MEMORY_PROPAGATION_POLICIES = [
  "local-only",
  "selected-environments",
  "trusted-all",
] as const;
export const BotMemoryPropagationPolicy = Schema.Literals(BOT_MEMORY_PROPAGATION_POLICIES);
export type BotMemoryPropagationPolicy = typeof BotMemoryPropagationPolicy.Type;

export const BotMemoryScopeCounts = Schema.Struct({
  global: NonNegativeInt,
  tag: NonNegativeInt,
  repo: NonNegativeInt,
  env: NonNegativeInt,
});
export type BotMemoryScopeCounts = typeof BotMemoryScopeCounts.Type;

export const BotMemoryItem = Schema.Struct({
  id: BotMemoryId,
  scopeKind: BotMemoryScopeKind,
  scopeKey: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  kind: BotMemoryKind,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MEMORY_SUMMARY_MAX_CHARS)),
  detail: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_DETAIL_MAX_CHARS)),
  pinned: Schema.Boolean,
  status: BotMemoryStatus,
  supersededBy: Schema.NullOr(BotMemoryId),
  trust: BotMemoryTrust,
  confidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  recallCount: NonNegativeInt,
  helpfulCount: NonNegativeInt,
  contradictedCount: NonNegativeInt,
  lastRecalledAt: Schema.NullOr(IsoDateTime),
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(RunId),
  sourceEnvironmentId: EnvironmentId,
  propagationPolicy: BotMemoryPropagationPolicy,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotMemoryItem = typeof BotMemoryItem.Type;

export const BotMemoryCompactItem = Schema.Struct({
  id: BotMemoryId,
  scopeKind: BotMemoryScopeKind,
  scopeKey: Schema.String,
  kind: BotMemoryKind,
  summary: Schema.String,
  pinned: Schema.Boolean,
  trust: BotMemoryTrust,
  confidence: Schema.Number,
  score: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
  sourceThreadId: Schema.NullOr(ThreadId),
  updatedAt: IsoDateTime,
});
export type BotMemoryCompactItem = typeof BotMemoryCompactItem.Type;

export const BotMemorySummarySnapshot = Schema.Struct({
  totalActive: NonNegativeInt,
  pinnedCount: NonNegativeInt,
  scopeCounts: BotMemoryScopeCounts,
  pinnedItems: Schema.Array(BotMemoryCompactItem),
  lastDreamAt: Schema.NullOr(IsoDateTime),
});
export type BotMemorySummarySnapshot = typeof BotMemorySummarySnapshot.Type;

export const BotMemoryListInput = Schema.Struct({
  scopeKind: Schema.optional(BotMemoryScopeKind),
  scopeKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  kind: Schema.optional(BotMemoryKind),
  status: Schema.optional(BotMemoryStatus),
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
  includeInactive: Schema.optional(Schema.Boolean),
  limit: Schema.optional(PositiveInt.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type BotMemoryListInput = typeof BotMemoryListInput.Type;

export const BotMemoryListResult = Schema.Struct({
  items: Schema.Array(BotMemoryItem),
  scopeCounts: BotMemoryScopeCounts,
  totalActive: NonNegativeInt,
  pinnedCount: NonNegativeInt,
  lastDreamAt: Schema.NullOr(IsoDateTime),
  embeddingStatus: Schema.optionalKey(BotMemoryEmbeddingStatus),
});
export type BotMemoryListResult = typeof BotMemoryListResult.Type;

export const BotMemorySearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  repositoryKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  tagIds: Schema.optional(Schema.Array(TagId).check(Schema.isMaxLength(16))),
  includeGlobal: Schema.optional(Schema.Boolean),
  includeEnv: Schema.optional(Schema.Boolean),
  kinds: Schema.optional(Schema.Array(BotMemoryKind).check(Schema.isMaxLength(4))),
  limit: Schema.optional(
    PositiveInt.check(Schema.isBetween({ minimum: 1, maximum: BOT_MEMORY_SEARCH_MAX_LIMIT })),
  ),
  minScore: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 5 }))),
  gateMode: Schema.optional(BotMemorySearchGateMode),
  includeDetail: Schema.optional(Schema.Boolean),
  recordRecall: Schema.optional(Schema.Boolean),
  callerThreadId: Schema.optional(ThreadId),
});
export type BotMemorySearchInput = typeof BotMemorySearchInput.Type;

export const BotMemorySearchResult = Schema.Struct({
  items: Schema.Array(BotMemoryCompactItem),
  totalCandidates: NonNegativeInt,
  truncated: Schema.Boolean,
});
export type BotMemorySearchResult = typeof BotMemorySearchResult.Type;

export const BotMemoryPackInput = Schema.Struct({
  ids: Schema.optional(
    Schema.Array(BotMemoryId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(BOT_MEMORY_HANDOFF_MAX_ITEMS),
    ),
  ),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  repositoryKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  tagIds: Schema.optional(Schema.Array(TagId).check(Schema.isMaxLength(16))),
  maxItems: Schema.optional(
    PositiveInt.check(Schema.isBetween({ minimum: 1, maximum: BOT_MEMORY_HANDOFF_MAX_ITEMS })),
  ),
  maxChars: Schema.optional(
    PositiveInt.check(Schema.isBetween({ minimum: 120, maximum: BOT_MEMORY_HANDOFF_MAX_CHARS })),
  ),
  mode: Schema.optional(Schema.Literals(["router_selected", "auto"])),
  targetThreadId: Schema.optional(ThreadId),
});
export type BotMemoryPackInput = typeof BotMemoryPackInput.Type;

export const BotMemoryPackResult = Schema.Struct({
  block: Schema.String,
  memoryIds: Schema.Array(BotMemoryId),
  itemCount: NonNegativeInt,
  charCount: NonNegativeInt,
  disabled: Schema.Boolean,
});
export type BotMemoryPackResult = typeof BotMemoryPackResult.Type;

export const BotMemorySuggestedSkill = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  sourceMemoryIds: Schema.Array(BotMemoryId),
});
export type BotMemorySuggestedSkill = typeof BotMemorySuggestedSkill.Type;

export const BotMemoryDreamResult = Schema.Struct({
  ran: Schema.Boolean,
  mergedCount: NonNegativeInt,
  promotedCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
  suggestedSkills: Schema.Array(BotMemorySuggestedSkill),
  ranAt: IsoDateTime,
});
export type BotMemoryDreamResult = typeof BotMemoryDreamResult.Type;

export const BotMemoryMutateInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create"),
    scopeKind: Schema.optional(BotMemoryScopeKind),
    scopeKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    kind: Schema.optional(BotMemoryKind),
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MEMORY_SUMMARY_MAX_CHARS)),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_MEMORY_DETAIL_MAX_CHARS))),
    pinned: Schema.optional(Schema.Boolean),
    trust: Schema.optional(BotMemoryTrust),
    confidence: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
    propagationPolicy: Schema.optional(BotMemoryPropagationPolicy),
    sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    sourceRunId: Schema.optional(Schema.NullOr(RunId)),
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    id: BotMemoryId,
    scopeKind: Schema.optional(BotMemoryScopeKind),
    scopeKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    kind: Schema.optional(BotMemoryKind),
    summary: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MEMORY_SUMMARY_MAX_CHARS)),
    ),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(BOT_MEMORY_DETAIL_MAX_CHARS))),
    pinned: Schema.optional(Schema.Boolean),
    status: Schema.optional(BotMemoryStatus),
    confidence: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
    propagationPolicy: Schema.optional(BotMemoryPropagationPolicy),
    expectedUpdatedAt: Schema.optional(IsoDateTime),
  }),
  Schema.Struct({
    action: Schema.Literal("delete"),
    id: BotMemoryId,
  }),
  Schema.Struct({
    action: Schema.Literal("feedback"),
    ids: Schema.Array(BotMemoryId).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    outcome: Schema.Literals(["helpful", "contradicted"]),
  }),
  Schema.Struct({
    action: Schema.Literal("dream"),
    force: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("reindex"),
    force: Schema.optional(Schema.Boolean),
  }),
]);
export type BotMemoryMutateInput = typeof BotMemoryMutateInput.Type;

export const BotMemoryMutateResult = Schema.Struct({
  item: Schema.NullOr(BotMemoryItem),
  dream: Schema.optionalKey(BotMemoryDreamResult),
  embeddingStatus: Schema.optionalKey(BotMemoryEmbeddingStatus),
  affectedCount: NonNegativeInt,
});
export type BotMemoryMutateResult = typeof BotMemoryMutateResult.Type;

export const BOT_MEMORY_SYNC_MAX_RECORDS = 500;

export const BotMemorySyncRecord = Schema.Struct({
  id: BotMemoryId,
  scopeKind: BotMemoryScopeKind,
  scopeKey: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  kind: BotMemoryKind,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_MEMORY_SUMMARY_MAX_CHARS)),
  detail: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_DETAIL_MAX_CHARS)),
  pinned: Schema.Boolean,
  status: BotMemoryStatus,
  supersededBy: Schema.NullOr(BotMemoryId),
  trust: BotMemoryTrust,
  confidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  sourceEnvironmentId: EnvironmentId,
  propagationPolicy: BotMemoryPropagationPolicy,
  hlcPhysicalMs: NonNegativeInt,
  hlcLogical: NonNegativeInt,
  hlcEnvironmentId: EnvironmentId,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotMemorySyncRecord = typeof BotMemorySyncRecord.Type;

export const BotMemorySyncPayload = Schema.Struct({
  records: Schema.Array(BotMemorySyncRecord).check(Schema.isMaxLength(BOT_MEMORY_SYNC_MAX_RECORDS)),
  afterId: Schema.optionalKey(Schema.NullOr(BotMemoryId)),
  moreBatches: Schema.optionalKey(Schema.Boolean),
});
export type BotMemorySyncPayload = typeof BotMemorySyncPayload.Type;

export const BotMemorySyncResult = Schema.Struct({
  appliedCount: NonNegativeInt,
  snapshot: BotMemorySyncPayload,
  nextAfterId: Schema.optionalKey(Schema.NullOr(BotMemoryId)),
});
export type BotMemorySyncResult = typeof BotMemorySyncResult.Type;

export function isBotMemoryRecordPortable(
  record: Pick<BotMemorySyncRecord, "scopeKind" | "scopeKey" | "kind" | "propagationPolicy">,
): boolean {
  if (record.propagationPolicy !== "trusted-all") return false;
  if (record.scopeKind === "env" || record.kind === "episode") return false;
  if (record.scopeKind === "repo" && record.scopeKey.startsWith("folder:")) return false;
  return true;
}

export function compareBotMemoryHlc(
  left: Pick<BotMemorySyncRecord, "hlcPhysicalMs" | "hlcLogical" | "hlcEnvironmentId">,
  right: Pick<BotMemorySyncRecord, "hlcPhysicalMs" | "hlcLogical" | "hlcEnvironmentId">,
): number {
  if (left.hlcPhysicalMs !== right.hlcPhysicalMs) {
    return left.hlcPhysicalMs > right.hlcPhysicalMs ? 1 : -1;
  }
  if (left.hlcLogical !== right.hlcLogical) {
    return left.hlcLogical > right.hlcLogical ? 1 : -1;
  }
  if (left.hlcEnvironmentId !== right.hlcEnvironmentId) {
    return left.hlcEnvironmentId > right.hlcEnvironmentId ? 1 : -1;
  }
  return 0;
}
