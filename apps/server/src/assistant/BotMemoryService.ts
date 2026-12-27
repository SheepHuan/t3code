import {
  BOT_MEMORY_AUTO_HANDOFF_MAX_CHARS,
  BOT_MEMORY_AUTO_HANDOFF_MAX_ITEMS,
  BOT_MEMORY_AUTO_HANDOFF_MIN_SCORE,
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_ITEMS,
  BOT_MEMORY_MAX_PINNED,
  BOT_MEMORY_SEARCH_DEFAULT_LIMIT,
  BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE,
  type BotMemoryEmbeddingStatus,
  BotMemoryError,
  BotMemoryId,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListInput,
  type BotMemoryListResult,
  type BotMemoryMutateInput,
  type BotMemoryMutateResult,
  type BotMemoryPackInput,
  type BotMemoryPackResult,
  type BotMemoryPropagationPolicy,
  type BotMemoryScopeKind,
  type BotMemorySearchInput,
  type BotMemorySearchResult,
  type BotMemorySummarySnapshot,
  type BotMemoryTrust,
  type EnvironmentId,
  IsoDateTime,
  type ProjectId,
  type TagId,
  resolveCanonicalTagIds,
  resolveRepositoryKey,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import { resolveBotWorkspaceDir } from "./botCharter.ts";
import {
  applyMmr,
  buildCorpusTermStats,
  formatHandoffBlock,
  normalizeMemoryDetail,
  normalizeMemorySummary,
  parseLegacyMemoryMarkdown,
  renderMemoriesAsMarkdown,
  scoreMemoryItem,
  toCompactMemoryItem,
  tokenJaccardSimilarity,
  tokenizeMemoryQuery,
  type ScoredMemoryCandidate,
} from "./botMemoryScoring.ts";
import * as BotMemoryEmbeddingService from "./BotMemoryEmbeddingService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import {
  fuseHybridMemories,
  type HybridFusionCandidate,
  type QuantizedEmbeddingInt8,
  type StoredMemoryEmbedding,
} from "./botMemoryVector.ts";

const NEAR_DUPLICATE_JACCARD_THRESHOLD = 0.85;
const EMBEDDING_BACKFILL_BATCH_SIZE = 32;
const EMBEDDING_BACKFILL_DEFAULT_LIMIT = 200;

function formatMemoryPassage(item: Pick<BotMemoryItem, "summary" | "detail">): string {
  return item.detail.trim().length > 0 ? `${item.summary}\n${item.detail}` : item.summary;
}

export interface ResolvedProjectMemoryScope {
  readonly repositoryKey: string | null;
  readonly tagIds: ReadonlyArray<TagId>;
}

export class BotMemoryService extends Context.Service<
  BotMemoryService,
  {
    readonly ensureLegacyImported: () => Effect.Effect<void, BotMemoryError>;
    readonly resolveProjectScope: (
      projectId: ProjectId,
    ) => Effect.Effect<ResolvedProjectMemoryScope>;
    readonly list: (
      input?: BotMemoryListInput,
    ) => Effect.Effect<BotMemoryListResult, BotMemoryError>;
    readonly get: (id: BotMemoryId) => Effect.Effect<BotMemoryItem | null, BotMemoryError>;
    readonly search: (
      input: BotMemorySearchInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<BotMemorySearchResult, BotMemoryError>;
    readonly mutate: (
      input: Exclude<BotMemoryMutateInput, { readonly action: "dream" }>,
    ) => Effect.Effect<BotMemoryMutateResult, BotMemoryError>;
    readonly packForHandoff: (
      input: BotMemoryPackInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<BotMemoryPackResult, BotMemoryError>;
    readonly getL0Summary: () => Effect.Effect<BotMemorySummarySnapshot, BotMemoryError>;
    readonly exportMarkdown: () => Effect.Effect<string, BotMemoryError>;
    readonly getEmbeddingStatus: () => Effect.Effect<BotMemoryEmbeddingStatus, BotMemoryError>;
    readonly backfillEmbeddings: (input?: {
      readonly limit?: number | undefined;
      readonly force?: boolean | undefined;
      readonly allowInstall?: boolean | undefined;
    }) => Effect.Effect<BotMemoryEmbeddingStatus, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryService") {}

function defaultPropagationPolicy(
  scopeKind: BotMemoryScopeKind,
  scopeKey: string,
  kind: BotMemoryKind,
  syncEnabled: boolean,
): BotMemoryPropagationPolicy {
  if (!syncEnabled) return "local-only";
  if (scopeKind === "env" || kind === "episode") return "local-only";
  if (scopeKind === "repo" && scopeKey.startsWith("folder:")) return "local-only";
  return "trusted-all";
}

function normalizeScope(input: {
  readonly scopeKind?: BotMemoryScopeKind | undefined;
  readonly scopeKey?: string | undefined;
  readonly selfEnvironmentId: EnvironmentId;
  readonly canonicalTagId?: ((tagId: TagId) => TagId | null) | undefined;
}): { readonly scopeKind: BotMemoryScopeKind; readonly scopeKey: string } {
  const scopeKind = input.scopeKind ?? "global";
  if (scopeKind === "global") {
    return { scopeKind: "global", scopeKey: "global" };
  }
  if (scopeKind === "env") {
    return { scopeKind: "env", scopeKey: String(input.selfEnvironmentId) };
  }
  const rawKey = input.scopeKey?.trim() ?? "";
  if (rawKey.length === 0) {
    return { scopeKind: "global", scopeKey: "global" };
  }
  if (scopeKind === "tag" && input.canonicalTagId !== undefined) {
    const resolved = input.canonicalTagId(rawKey as TagId);
    return { scopeKind: "tag", scopeKey: String(resolved ?? rawKey) };
  }
  return { scopeKind, scopeKey: rawKey };
}

const make = Effect.gen(function* () {
  const store = yield* BotMemoryStore.BotMemoryStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const tagService = yield* Effect.serviceOption(TagService.TagService);
  const embeddingService = yield* Effect.serviceOption(
    BotMemoryEmbeddingService.BotMemoryEmbeddingService,
  );
  const importMutex = yield* Semaphore.make(1);
  const backfillMutex = yield* Semaphore.make(1);
  let legacyImportChecked = false;

  const nowParts = Effect.fnUntraced(function* () {
    const now = yield* DateTime.now;
    return {
      nowMs: DateTime.toEpochMillis(now),
      nowIso: IsoDateTime.make(DateTime.formatIso(now)),
    };
  });

  const requireBotEnabled = Effect.fnUntraced(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    if (!settings.botEnabled) {
      return yield* new BotMemoryError({ reason: "disabled" });
    }
    return settings;
  });

  const getSelfEnvId = Effect.fnUntraced(function* () {
    const descriptor = yield* environment.getDescriptor.pipe(
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    return descriptor.environmentId;
  });

  const loadTagsMap = Effect.fnUntraced(function* () {
    if (Option.isNone(tagService)) return null;
    const snapshot = yield* tagService.value.snapshot.pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return null;
    return {
      tagsById: new Map(snapshot.tags.map((tag) => [tag.id, tag] as const)),
      repositoryTags: snapshot.repositoryTags,
    };
  });

  const resolveProjectScope: BotMemoryService["Service"]["resolveProjectScope"] = Effect.fn(
    "BotMemoryService.resolveProjectScope",
  )(function* (projectId) {
    if (Option.isNone(projectService)) {
      return { repositoryKey: null, tagIds: [] };
    }
    const projectOpt = yield* projectService.value
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(projectOpt)) {
      return { repositoryKey: null, tagIds: [] };
    }
    const project = projectOpt.value;
    const selfEnvId = yield* environment.getDescriptor.pipe(
      Effect.map((d) => d.environmentId),
      Effect.orElseSucceed(() => null),
    );
    if (selfEnvId === null) {
      return { repositoryKey: null, tagIds: [] };
    }
    const repositoryKey = resolveRepositoryKey({
      environmentId: selfEnvId,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity,
    });
    const tagData = yield* loadTagsMap();
    if (tagData === null) {
      return { repositoryKey, tagIds: [] };
    }
    const boundTagIds = tagData.repositoryTags
      .filter((binding) => binding.deletedAt === null && binding.repositoryKey === repositoryKey)
      .map((binding) => binding.tagId);
    const canonical = resolveCanonicalTagIds(boundTagIds, tagData.tagsById);
    return { repositoryKey, tagIds: canonical };
  });

  const ensureLegacyImported: BotMemoryService["Service"]["ensureLegacyImported"] = Effect.fn(
    "BotMemoryService.ensureLegacyImported",
  )(function* () {
    if (legacyImportChecked) return;
    yield* importMutex.withPermit(
      Effect.gen(function* () {
        if (legacyImportChecked) return;
        const meta = yield* store.getMeta();
        if (meta.legacyImportedAt !== null) {
          legacyImportChecked = true;
          return;
        }
        const { nowMs, nowIso } = yield* nowParts();
        const scratchRoot = Option.isSome(managedFolders)
          ? Option.getOrNull(yield* managedFolders.value.scratchRoot)
          : null;
        const botDir = resolveBotWorkspaceDir({ path, scratchRoot, baseDir: config.baseDir });
        const legacyPath = path.join(botDir, "MEMORY.md");
        const content = yield* fileSystem
          .readFileString(legacyPath)
          .pipe(Effect.orElseSucceed(() => null));

        if (content !== null && content.trim().length > 0) {
          const entries = parseLegacyMemoryMarkdown(content);
          const selfEnvId = yield* getSelfEnvId();
          const existing = yield* store.listActiveInScopes({
            scopes: [{ scopeKind: "global", scopeKey: "global" }],
            limit: 300,
          });
          const seenSummaries = new Set(existing.map((item) => item.summary.toLowerCase()));
          for (const entry of entries) {
            if (seenSummaries.has(entry.summary.toLowerCase())) continue;
            seenSummaries.add(entry.summary.toLowerCase());
            const id = BotMemoryId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
                ),
            );
            yield* store.insert({
              id,
              scopeKind: "global",
              scopeKey: "global",
              kind: entry.kind,
              summary: entry.summary,
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceThreadId: null,
              sourceRunId: null,
              sourceEnvironmentId: selfEnvId,
              propagationPolicy: "local-only",
              hlcPhysicalMs: nowMs,
              hlcLogical: 0,
              hlcEnvironmentId: selfEnvId,
              nowIso,
            });
          }
        }

        yield* store.updateMeta({ legacyImportedAt: nowIso });
        legacyImportChecked = true;
      }),
    );
  });

  const enforcePinBudget = Effect.fnUntraced(function* (
    excludeId: BotMemoryId,
    nowMs: number,
    nowIso: IsoDateTime,
    selfEnvId: EnvironmentId,
  ) {
    const pinned = yield* store.listPinned(BOT_MEMORY_MAX_PINNED + 5);
    const others = pinned.filter((item) => item.id !== excludeId);
    if (others.length < BOT_MEMORY_MAX_PINNED) return;
    // Unpin oldest pinned entries beyond the hard cap so L0 core never bloats.
    const toUnpin = others.slice(BOT_MEMORY_MAX_PINNED - 1);
    for (const stale of toUnpin) {
      yield* store.update(stale.id, {
        pinned: false,
        hlcPhysicalMs: nowMs,
        hlcLogical: 0,
        hlcEnvironmentId: selfEnvId,
        nowIso,
      });
    }
  });

  const list: BotMemoryService["Service"]["list"] = Effect.fn("BotMemoryService.list")(
    function* (input) {
      yield* requireBotEnabled();
      yield* ensureLegacyImported();
      const query = input?.query?.trim() ?? "";
      const rawItems = yield* store.list({
        scopeKind: input?.scopeKind,
        scopeKey: input?.scopeKey,
        kind: input?.kind,
        status: input?.status,
        includeInactive: input?.includeInactive,
        limit: query.length > 0 ? 300 : (input?.limit ?? 100),
      });

      const filteredItems =
        query.length === 0
          ? rawItems
          : rawItems
              .filter((item) => {
                const needle = query.normalize("NFC").toLowerCase();
                const haystack = `${item.summary}\n${item.detail}\n${item.scopeKey}`
                  .normalize("NFC")
                  .toLowerCase();
                return haystack.includes(needle);
              })
              .slice(0, input?.limit ?? 100);

      const [{ scopeCounts, totalActive, pinnedCount }, meta] = yield* Effect.all([
        store.getScopeCounts(),
        store.getMeta(),
      ]);
      const embeddingStatus = yield* computeEmbeddingStatus(totalActive);

      return {
        items: filteredItems,
        scopeCounts,
        totalActive,
        pinnedCount,
        lastDreamAt: meta.lastDreamAt,
        embeddingStatus,
      };
    },
  );

  // Untraced: shares caller span for list, getEmbeddingStatus, and backfillEmbeddings.
  const computeEmbeddingStatus = Effect.fnUntraced(function* (knownTotalActive?: number) {
    const totalActive =
      knownTotalActive !== undefined
        ? knownTotalActive
        : (yield* store.getScopeCounts()).totalActive;
    if (Option.isNone(embeddingService)) {
      return {
        mode: "off" as const,
        modelId: null,
        state: "disabled" as const,
        indexedCount: 0,
        totalActive,
        pendingCount: 0,
        lastError: null,
      } satisfies BotMemoryEmbeddingStatus;
    }
    const runtime = yield* embeddingService.value.getRuntimeSnapshot();
    if (runtime.mode === "off" || runtime.modelId === null) {
      return {
        mode: runtime.mode,
        modelId: runtime.modelId,
        state: runtime.mode === "off" ? ("disabled" as const) : runtime.state,
        indexedCount: 0,
        totalActive,
        pendingCount: 0,
        lastError: runtime.lastError,
      } satisfies BotMemoryEmbeddingStatus;
    }
    const indexedCount = yield* store.countIndexedForModel(runtime.modelId);
    const pendingCount = Math.max(0, totalActive - indexedCount);
    const state = pendingCount === 0 && runtime.state !== "error" ? "ready" : runtime.state;
    return {
      mode: runtime.mode,
      modelId: runtime.modelId,
      state,
      indexedCount,
      totalActive,
      pendingCount,
      lastError: runtime.lastError,
    } satisfies BotMemoryEmbeddingStatus;
  });

  // Untraced: fire-and-forget helper triggered after create/update writes.
  const scheduleSingleEmbed = Effect.fnUntraced(function* (item: BotMemoryItem) {
    if (Option.isNone(embeddingService)) return;
    const activeConfig = yield* embeddingService.value.getActiveConfig();
    if (activeConfig.mode === "off" || activeConfig.modelId === null) return;
    const task = Effect.gen(function* () {
      const embedded = yield* embeddingService.value.embedPassages([formatMemoryPassage(item)], {
        allowInstall: false,
      });
      const vector = embedded?.embeddings[0];
      if (embedded === null || vector === undefined) return;
      const { nowIso } = yield* nowParts();
      yield* store.updateEmbedding({
        id: item.id,
        model: embedded.modelId,
        dim: vector.dim,
        bytes: vector.bytes,
        scale: vector.scale,
        nowIso,
      });
    }).pipe(Effect.ignore);
    yield* Effect.forkDetach(task);
  });

  const getEmbeddingStatus: BotMemoryService["Service"]["getEmbeddingStatus"] = Effect.fn(
    "BotMemoryService.getEmbeddingStatus",
  )(function* () {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    return yield* computeEmbeddingStatus();
  });

  const backfillEmbeddings: BotMemoryService["Service"]["backfillEmbeddings"] = Effect.fn(
    "BotMemoryService.backfillEmbeddings",
  )(function* (input) {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    if (Option.isNone(embeddingService)) {
      return yield* computeEmbeddingStatus();
    }
    return yield* backfillMutex.withPermit(
      Effect.gen(function* () {
        if (input?.force === true) {
          yield* store.clearAllEmbeddings();
        }
        const activeConfig = yield* embeddingService.value.getActiveConfig();
        if (activeConfig.mode === "off" || activeConfig.modelId === null) {
          return yield* computeEmbeddingStatus();
        }
        const allowInstall = input?.allowInstall === true;
        const prepared = yield* embeddingService.value.prepare({ allowInstall });
        const activeModelId = prepared.modelId ?? activeConfig.modelId;
        if (prepared.mode === "off" || activeModelId === null || prepared.state === "error") {
          return yield* computeEmbeddingStatus();
        }
        const pending = yield* store.listNeedingEmbedding({
          activeModelId,
          limit: input?.limit ?? EMBEDDING_BACKFILL_DEFAULT_LIMIT,
        });
        for (let offset = 0; offset < pending.length; offset += EMBEDDING_BACKFILL_BATCH_SIZE) {
          const batch = pending.slice(offset, offset + EMBEDDING_BACKFILL_BATCH_SIZE);
          const embedded = yield* embeddingService.value.embedPassages(
            batch.map(formatMemoryPassage),
            { allowInstall },
          );
          if (embedded === null || embedded.embeddings.length !== batch.length) {
            break;
          }
          const { nowIso } = yield* nowParts();
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i]!;
            const vector = embedded.embeddings[i]!;
            yield* store.updateEmbedding({
              id: item.id,
              model: embedded.modelId,
              dim: vector.dim,
              bytes: vector.bytes,
              scale: vector.scale,
              nowIso,
            });
          }
        }
        return yield* computeEmbeddingStatus();
      }),
    );
  });

  const get: BotMemoryService["Service"]["get"] = Effect.fn("BotMemoryService.get")(function* (id) {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    return yield* store.getById(id);
  });

  const buildSearchScopes = Effect.fnUntraced(function* (input: {
    readonly projectId?: ProjectId | undefined;
    readonly repositoryKey?: string | undefined;
    readonly tagIds?: ReadonlyArray<TagId> | undefined;
    readonly includeGlobal?: boolean | undefined;
    readonly includeEnv?: boolean | undefined;
  }) {
    const selfEnvId = yield* getSelfEnvId();
    const scopes: Array<BotMemoryStore.BotMemoryScopeSelector> = [];
    const seen = new Set<string>();
    const pushScope = (scopeKind: BotMemoryScopeKind, scopeKey: string) => {
      const key = `${scopeKind}\0${scopeKey}`;
      if (seen.has(key)) return;
      seen.add(key);
      scopes.push({ scopeKind, scopeKey });
    };

    let resolvedRepoKey = input.repositoryKey?.trim() || null;
    const tagIdSet = new Set<TagId>(input.tagIds ?? []);

    if (input.projectId !== undefined) {
      const projectScope = yield* resolveProjectScope(input.projectId);
      resolvedRepoKey ??= projectScope.repositoryKey;
      for (const tagId of projectScope.tagIds) {
        tagIdSet.add(tagId);
      }
    }

    if (resolvedRepoKey !== null) {
      pushScope("repo", resolvedRepoKey);
    }

    if (tagIdSet.size > 0) {
      const tagData = yield* loadTagsMap();
      const canonicalIds =
        tagData !== null ? resolveCanonicalTagIds([...tagIdSet], tagData.tagsById) : [...tagIdSet];
      for (const tagId of canonicalIds) {
        pushScope("tag", String(tagId));
      }
    }

    if (input.includeEnv !== false) {
      pushScope("env", String(selfEnvId));
    }
    if (input.includeGlobal !== false) {
      pushScope("global", "global");
    }

    return scopes;
  });

  const search: BotMemoryService["Service"]["search"] = Effect.fn("BotMemoryService.search")(
    function* (input) {
      yield* requireBotEnabled();
      yield* ensureLegacyImported();

      const scopes = yield* buildSearchScopes({
        projectId: input.projectId,
        repositoryKey: input.repositoryKey,
        tagIds: input.tagIds,
        includeGlobal: input.includeGlobal,
        includeEnv: input.includeEnv,
      });
      if (scopes.length === 0) {
        return { items: [], totalCandidates: 0, truncated: false };
      }

      const limit = input.limit ?? BOT_MEMORY_SEARCH_DEFAULT_LIMIT;
      const minScore = input.minScore ?? BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE;
      const terms = tokenizeMemoryQuery(input.query);
      const { nowMs, nowIso } = yield* nowParts();

      // Combine FTS5 candidates with bounded in-scope scan so short tokens (<3 chars, e.g. "PR", "CI", "vp") never miss.
      const ftsCandidates = yield* store.searchFtsCandidates({
        query: input.query,
        scopes,
        kinds: input.kinds,
        limit: limit * 4,
      });
      const ftsRankById = new Map(
        ftsCandidates.map((entry) => [entry.item.id, entry.ftsRankNormalized] as const),
      );

      const candidateMap = new Map<BotMemoryId, BotMemoryItem>();
      for (const entry of ftsCandidates) {
        candidateMap.set(entry.item.id, entry.item);
      }

      const needsFallbackScan =
        candidateMap.size < limit * 3 ||
        terms.asciiTokens.some((token) => token.length < 3) ||
        terms.hasShortExpansionToken ||
        terms.cjkSingleChars.length > 0;
      if (needsFallbackScan) {
        const scopedItems = yield* store.listActiveInScopes({
          scopes,
          kinds: input.kinds,
          limit: 300,
        });
        for (const item of scopedItems) {
          if (!candidateMap.has(item.id)) {
            candidateMap.set(item.id, item);
          }
        }
      }

      let queryVec: {
        readonly modelId: string;
        readonly embedding: QuantizedEmbeddingInt8;
      } | null = null;
      if (Option.isSome(embeddingService)) {
        const activeConfig = yield* embeddingService.value.getActiveConfig();
        if (activeConfig.mode !== "off" && activeConfig.modelId !== null) {
          queryVec = yield* embeddingService.value.embedQuery(input.query);
        }
      }

      if (queryVec !== null) {
        const scopedWithEmbeddings = yield* store.listActiveEmbeddingsInScopes({
          scopes,
          kinds: input.kinds,
          limit: 500,
        });
        const embeddingById = new Map<BotMemoryId, StoredMemoryEmbedding | null>();
        for (const entry of scopedWithEmbeddings) {
          embeddingById.set(entry.item.id, entry.embedding);
          if (
            entry.embedding !== null &&
            entry.embedding.model === queryVec.modelId &&
            !candidateMap.has(entry.item.id)
          ) {
            candidateMap.set(entry.item.id, entry.item);
          }
        }
        const mergedCandidates = Array.from(candidateMap.values());
        const corpusStats = buildCorpusTermStats(mergedCandidates);
        const hybridCandidates: ReadonlyArray<HybridFusionCandidate> = mergedCandidates.map(
          (item) => ({
            item,
            sparseScore: scoreMemoryItem({
              item,
              terms,
              nowMs,
              ftsRankNormalized: ftsRankById.get(item.id),
              corpusStats,
            }),
            embedding: embeddingById.get(item.id) ?? null,
          }),
        );
        const fused = fuseHybridMemories({
          candidates: hybridCandidates,
          queryEmbedding: queryVec.embedding,
          activeModelId: queryVec.modelId,
          gateMode: input.gateMode ?? "router",
          minSparseScore: minScore,
          limit,
        });

        if (
          input.recordRecall !== false &&
          fused.length > 0 &&
          input.callerThreadId !== undefined
        ) {
          const logId = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `recall-${nowMs}`));
          yield* store
            .recordRecall({
              logId,
              threadId: input.callerThreadId,
              memoryIds: fused.map((entry) => entry.item.id),
              channel: "search",
              nowIso,
            })
            .pipe(Effect.ignore);
        }

        return {
          items: fused.map((entry) =>
            toCompactMemoryItem(entry.item, {
              score: entry.score,
              includeDetail: input.includeDetail,
            }),
          ),
          totalCandidates: fused.length,
          truncated: false,
        };
      }

      const candidates = Array.from(candidateMap.values());
      const corpusStats = buildCorpusTermStats(candidates);
      const scored: Array<ScoredMemoryCandidate> = [];
      for (const item of candidates) {
        const score = scoreMemoryItem({
          item,
          terms,
          nowMs,
          ftsRankNormalized: ftsRankById.get(item.id),
          corpusStats,
        });
        if (score >= minScore) {
          scored.push({ item, score });
        }
      }

      const ranked = applyMmr(scored, limit);

      if (input.recordRecall !== false && ranked.length > 0 && input.callerThreadId !== undefined) {
        const logId = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `recall-${nowMs}`));
        yield* store
          .recordRecall({
            logId,
            threadId: input.callerThreadId,
            memoryIds: ranked.map((entry) => entry.item.id),
            channel: "search",
            nowIso,
          })
          .pipe(Effect.ignore);
      }

      return {
        items: ranked.map((entry) =>
          toCompactMemoryItem(entry.item, {
            score: entry.score,
            includeDetail: input.includeDetail,
          }),
        ),
        totalCandidates: scored.length,
        truncated: scored.length > ranked.length,
      };
    },
  );

  const mutate: BotMemoryService["Service"]["mutate"] = Effect.fn("BotMemoryService.mutate")(
    function* (input) {
      const settings = yield* requireBotEnabled();
      yield* ensureLegacyImported();
      const selfEnvId = yield* getSelfEnvId();
      const { nowMs, nowIso } = yield* nowParts();

      switch (input.action) {
        case "create": {
          const summary = normalizeMemorySummary(input.summary);
          if (summary.length === 0) {
            return yield* new BotMemoryError({ reason: "invalid" });
          }
          const detail = normalizeMemoryDetail(input.detail ?? "");
          const tagData = yield* loadTagsMap();
          const scope = normalizeScope({
            scopeKind: input.scopeKind,
            scopeKey: input.scopeKey,
            selfEnvironmentId: selfEnvId,
            canonicalTagId:
              tagData === null
                ? undefined
                : (tagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null,
          });
          const kind: BotMemoryKind = input.kind ?? "fact";
          const trust: BotMemoryTrust = input.trust ?? "user_explicit";
          const pinned = input.pinned ?? false;

          // Heuristic near-duplicate guard within the same scope to prevent bloat.
          const existingInScope = yield* store.listActiveInScopes({
            scopes: [scope],
            limit: 120,
          });
          for (const candidate of existingInScope) {
            const sim = tokenJaccardSimilarity(candidate.summary, summary);
            if (
              sim >= NEAR_DUPLICATE_JACCARD_THRESHOLD ||
              candidate.summary.toLowerCase() === summary.toLowerCase()
            ) {
              if (pinned && !candidate.pinned) {
                yield* enforcePinBudget(candidate.id, nowMs, nowIso, selfEnvId);
              }
              const mergedDetail =
                detail.length > candidate.detail.length ? detail : candidate.detail;
              const updated = yield* store.update(candidate.id, {
                kind,
                summary,
                detail: mergedDetail,
                pinned: pinned || candidate.pinned,
                confidence: Math.max(candidate.confidence, input.confidence ?? 0.85),
                hlcPhysicalMs: nowMs,
                hlcLogical: 0,
                hlcEnvironmentId: selfEnvId,
                nowIso,
              });
              if (updated !== null) {
                yield* scheduleSingleEmbed(updated);
              }
              return { item: updated, affectedCount: 1 };
            }
          }

          const id = BotMemoryId.make(
            yield* random
              .uuidV4()
              .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause }))),
          );
          if (pinned) {
            yield* enforcePinBudget(id, nowMs, nowIso, selfEnvId);
          }

          const propagationPolicy =
            input.propagationPolicy ??
            defaultPropagationPolicy(
              scope.scopeKind,
              scope.scopeKey,
              kind,
              settings.botMemorySyncEnabled,
            );
          const created = yield* store.insert({
            id,
            scopeKind: scope.scopeKind,
            scopeKey: scope.scopeKey,
            kind,
            summary,
            detail,
            pinned,
            status: "active",
            supersededBy: null,
            trust,
            confidence: input.confidence ?? (trust === "user_explicit" ? 0.95 : 0.8),
            sourceThreadId: input.sourceThreadId ?? null,
            sourceRunId: input.sourceRunId ?? null,
            sourceEnvironmentId: selfEnvId,
            propagationPolicy,
            hlcPhysicalMs: nowMs,
            hlcLogical: 0,
            hlcEnvironmentId: selfEnvId,
            nowIso,
          });
          yield* scheduleSingleEmbed(created);
          return { item: created, affectedCount: 1 };
        }

        case "update": {
          const existing = yield* store.getById(input.id);
          if (existing === null || existing.status === "deleted") {
            return yield* new BotMemoryError({ reason: "not_found" });
          }
          const tagData = yield* loadTagsMap();
          const nextScope =
            input.scopeKind !== undefined || input.scopeKey !== undefined
              ? normalizeScope({
                  scopeKind: input.scopeKind ?? existing.scopeKind,
                  scopeKey: input.scopeKey ?? existing.scopeKey,
                  selfEnvironmentId: selfEnvId,
                  canonicalTagId:
                    tagData === null
                      ? undefined
                      : (tagId) => resolveCanonicalTagIds([tagId], tagData.tagsById)[0] ?? null,
                })
              : undefined;
          const nextSummary =
            input.summary !== undefined ? normalizeMemorySummary(input.summary) : undefined;
          const nextDetail =
            input.detail !== undefined ? normalizeMemoryDetail(input.detail) : undefined;
          if (input.pinned === true && !existing.pinned) {
            yield* enforcePinBudget(existing.id, nowMs, nowIso, selfEnvId);
          }
          const updated = yield* store.update(input.id, {
            scopeKind: nextScope?.scopeKind,
            scopeKey: nextScope?.scopeKey,
            kind: input.kind,
            summary: nextSummary,
            detail: nextDetail,
            pinned: input.pinned,
            status: input.status,
            confidence: input.confidence,
            propagationPolicy: input.propagationPolicy,
            hlcPhysicalMs: nowMs,
            hlcLogical: 0,
            hlcEnvironmentId: selfEnvId,
            nowIso,
          });
          if (updated !== null && (input.summary !== undefined || input.detail !== undefined)) {
            yield* scheduleSingleEmbed(updated);
          }
          return { item: updated, affectedCount: updated === null ? 0 : 1 };
        }

        case "delete": {
          const deleted = yield* store.softDelete({
            id: input.id,
            nowIso,
            hlcPhysicalMs: nowMs,
            hlcEnvironmentId: selfEnvId,
          });
          return { item: null, affectedCount: deleted ? 1 : 0 };
        }

        case "feedback": {
          const count = yield* store.applyFeedback({
            ids: input.ids,
            outcome: input.outcome,
            nowIso,
          });
          return { item: null, affectedCount: count };
        }

        case "reindex": {
          const embeddingStatus = yield* backfillEmbeddings({
            limit: EMBEDDING_BACKFILL_DEFAULT_LIMIT,
            force: input.force === true,
            allowInstall: true,
          });
          return {
            item: null,
            embeddingStatus,
            affectedCount: embeddingStatus.indexedCount,
          };
        }
      }
    },
  );

  const packForHandoff: BotMemoryService["Service"]["packForHandoff"] = Effect.fn(
    "BotMemoryService.packForHandoff",
  )(function* (input) {
    const settings = yield* requireBotEnabled();
    yield* ensureLegacyImported();

    if (settings.botThreadMemoryHandoff === "off") {
      return { block: "", memoryIds: [], itemCount: 0, charCount: 0, disabled: true };
    }

    const mode = input.mode ?? "router_selected";
    if (mode === "auto" && settings.botThreadMemoryHandoff !== "auto") {
      return { block: "", memoryIds: [], itemCount: 0, charCount: 0, disabled: true };
    }

    const maxItems =
      input.maxItems ??
      (mode === "auto" ? BOT_MEMORY_AUTO_HANDOFF_MAX_ITEMS : BOT_MEMORY_HANDOFF_MAX_ITEMS);
    const maxChars =
      input.maxChars ??
      (mode === "auto" ? BOT_MEMORY_AUTO_HANDOFF_MAX_CHARS : BOT_MEMORY_HANDOFF_MAX_CHARS);

    let items: ReadonlyArray<BotMemoryItem> = [];
    if (input.ids !== undefined && input.ids.length > 0) {
      const fetched = yield* store.getByIds(input.ids);
      items = fetched.filter((item) => item.status === "active").slice(0, maxItems);
    } else if (input.query !== undefined && input.query.trim().length > 0) {
      const found = yield* search({
        query: input.query,
        projectId: input.projectId,
        repositoryKey: input.repositoryKey,
        tagIds: input.tagIds,
        limit: maxItems,
        minScore:
          mode === "auto" ? BOT_MEMORY_AUTO_HANDOFF_MIN_SCORE : BOT_MEMORY_SEARCH_DEFAULT_MIN_SCORE,
        gateMode: mode === "auto" ? "auto" : "router",
        recordRecall: false,
      });
      if (found.items.length > 0) {
        items = yield* store.getByIds(found.items.map((item) => item.id));
      }
    }

    const { block, includedIds } = formatHandoffBlock({ items, mode, maxChars });

    if (includedIds.length > 0 && input.targetThreadId !== undefined) {
      const { nowMs, nowIso } = yield* nowParts();
      const logId = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => `handoff-${nowMs}`));
      yield* store
        .recordRecall({
          logId,
          threadId: input.targetThreadId,
          memoryIds: includedIds,
          channel: `handoff:${mode}`,
          nowIso,
        })
        .pipe(Effect.ignore);
    }

    return {
      block,
      memoryIds: [...includedIds],
      itemCount: includedIds.length,
      charCount: block.length,
      disabled: false,
    };
  });

  const getL0Summary: BotMemoryService["Service"]["getL0Summary"] = Effect.fn(
    "BotMemoryService.getL0Summary",
  )(function* () {
    yield* requireBotEnabled();
    yield* ensureLegacyImported();
    const [{ scopeCounts, totalActive, pinnedCount }, pinned, meta] = yield* Effect.all([
      store.getScopeCounts(),
      store.listPinned(BOT_MEMORY_MAX_PINNED),
      store.getMeta(),
    ]);
    return {
      totalActive,
      pinnedCount,
      scopeCounts,
      pinnedItems: pinned.map((item) => toCompactMemoryItem(item)),
      lastDreamAt: meta.lastDreamAt,
    };
  });

  const exportMarkdown: BotMemoryService["Service"]["exportMarkdown"] = Effect.fn(
    "BotMemoryService.exportMarkdown",
  )(function* () {
    const settings = yield* requireBotEnabled();
    yield* ensureLegacyImported();
    const items = yield* store.list({ status: "active", limit: 200 });
    return renderMemoriesAsMarkdown(items, settings.botName);
  });

  return BotMemoryService.of({
    ensureLegacyImported,
    resolveProjectScope,
    list,
    get,
    search,
    mutate,
    packForHandoff,
    getL0Summary,
    exportMarkdown,
    getEmbeddingStatus,
    backfillEmbeddings,
  });
});

export const layer = Layer.effect(BotMemoryService, make);
