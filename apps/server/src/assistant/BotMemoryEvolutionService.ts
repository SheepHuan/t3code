import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  type BotMemoryDreamResult,
  BotMemoryError,
  BotMemoryId,
  BotMemoryKind,
  BotMemoryScopeKind,
  type BotMemorySuggestedSkill,
  type BotMemoryTrust,
  IsoDateTime,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type RunId,
  type TagId,
  type ThreadId,
  TrimmedNonEmptyString,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import {
  detectCaptureSignal,
  detectCorrectionSignal,
  extractReferencedLocalThreadIds,
  hasNearDuplicateConflict,
  higherMemoryTrust,
  isCorrectionRelevantToMemory,
  mergeMemoryDetails,
  normalizeMemoryDetail,
  normalizeMemorySummary,
  strictestPropagationPolicy,
  tokenJaccardSimilarity,
  truncateChars,
} from "./botMemoryScoring.ts";

const EVOLUTION_TIMEOUT = "20 seconds";
const DREAM_COOLDOWN_MS = 12 * 60 * 60 * 1_000;
const EPISODE_ARCHIVE_AGE_MS = 45 * 24 * 60 * 60 * 1_000;
const DREAM_NEAR_DUPLICATE_JACCARD = 0.82;
const CAPTURE_TRANSCRIPT_MAX_CHARS = 4_000;
const COMPACTION_FLUSH_MESSAGE_LIMIT = 40;
const COMPACTION_FLUSH_USER_BUDGET_CHARS = 2_400;
const COMPACTION_FLUSH_ASSISTANT_BUDGET_CHARS = 1_200;

const CaptureOperation = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    scopeKind: BotMemoryScopeKind,
    scopeKey: Schema.optional(Schema.String),
    kind: BotMemoryKind,
    summary: Schema.String,
    detail: Schema.optional(Schema.String),
    confidence: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    op: Schema.Literal("supersede"),
    targetId: Schema.String,
    summary: Schema.String,
    detail: Schema.optional(Schema.String),
    confidence: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    op: Schema.Literal("merge"),
    targetId: Schema.String,
    summary: Schema.String,
    detail: Schema.optional(Schema.String),
    confidence: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    op: Schema.Literal("contradict"),
    targetId: Schema.String,
  }),
]);

const CaptureReply = Schema.Struct({
  operations: Schema.Array(CaptureOperation),
});

const DreamMerge = Schema.Struct({
  sourceIds: Schema.Array(Schema.String),
  scopeKind: BotMemoryScopeKind,
  scopeKey: Schema.String,
  kind: BotMemoryKind,
  summary: Schema.String,
  detail: Schema.optional(Schema.String),
});

const DreamPromotion = Schema.Struct({
  sourceId: Schema.String,
  newKind: Schema.Literals(["preference", "fact", "lesson"]),
  summary: Schema.String,
  detail: Schema.optional(Schema.String),
});

const DreamSuggestedSkill = Schema.Struct({
  title: Schema.String,
  summary: Schema.String,
  sourceMemoryIds: Schema.Array(Schema.String),
});

const DreamReply = Schema.Struct({
  merges: Schema.Array(DreamMerge),
  promotions: Schema.Array(DreamPromotion),
  archiveIds: Schema.Array(Schema.String),
  suggestedSkills: Schema.Array(DreamSuggestedSkill),
});

export interface CaptureConversationInput {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly userText: string;
  readonly assistantText: string;
  readonly projectId?: ProjectId | undefined;
  readonly repositoryKey?: string | undefined;
  readonly tagIds?: ReadonlyArray<TagId> | undefined;
  readonly force?: boolean | undefined;
  readonly reason?: "turn_end" | "compaction_flush" | undefined;
}

export interface CaptureConversationResult {
  readonly ran: boolean;
  readonly addedCount: number;
  readonly supersededCount: number;
  readonly mergedCount: number;
  readonly contradictedCount: number;
}

export interface CaptureLaneRecoveryInput {
  readonly targetThreadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly projectId: ProjectId;
  readonly threadTitle: string;
  readonly faultSummary: string;
  readonly resolutionSummary: string;
}

export class BotMemoryEvolutionService extends Context.Service<
  BotMemoryEvolutionService,
  {
    readonly captureFromConversation: (
      input: CaptureConversationInput,
    ) => Effect.Effect<CaptureConversationResult>;
    readonly captureFromLaneRecovery: (
      input: CaptureLaneRecoveryInput,
    ) => Effect.Effect<CaptureConversationResult>;
    readonly flushBeforeBotCompaction: (
      threadId: ThreadId,
    ) => Effect.Effect<CaptureConversationResult>;
    readonly recordHandoffOutcome: (input: {
      readonly targetThreadId: ThreadId;
      readonly runId?: RunId | undefined;
    }) => Effect.Effect<number>;
    readonly runDream: (input?: {
      readonly force?: boolean | undefined;
    }) => Effect.Effect<BotMemoryDreamResult, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryEvolutionService") {}

const EMPTY_CAPTURE: CaptureConversationResult = {
  ran: false,
  addedCount: 0,
  supersededCount: 0,
  mergedCount: 0,
  contradictedCount: 0,
};

function buildCapturePrompt(input: {
  readonly transcript: string;
  readonly defaultRepoKey: string | null;
  readonly tagHints: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly existingItems: ReadonlyArray<{
    readonly id: string;
    readonly scopeKind: string;
    readonly scopeKey: string;
    readonly kind: string;
    readonly summary: string;
  }>;
  readonly isRecoveryLesson?: boolean | undefined;
}): string {
  const scopeGuidance = [
    '- "global" (scopeKey="global"): durable user communication preferences, cross-repo style rules, standing workflow habits.',
    input.defaultRepoKey !== null
      ? `- "repo" (scopeKey="${input.defaultRepoKey}"): pitfalls, build/test/review quirks, and architecture conventions specific to this repository.`
      : '- "repo": repository-specific lessons/conventions (only when an exact repositoryKey is shown below).',
    input.tagHints.length > 0
      ? `- "tag" (scopeKey=<tagId>): domain conventions shared by repositories under a tag. Known tags: ${input.tagHints.map((t) => `${t.id} (${t.name})`).join(", ")}.`
      : '- "tag": only use if an explicit tagId is known.',
    '- "env" (scopeKey="local"): machine-specific paths, ports, local simulators, or host constraints.',
  ].join("\n");

  const existingLines =
    input.existingItems.length === 0
      ? "(none)"
      : input.existingItems
          .map(
            (item) =>
              `- [${item.id}] (${item.scopeKind}:${item.scopeKey} | ${item.kind}) ${item.summary}`,
          )
          .join("\n");

  const role = input.isRecoveryLesson
    ? "You are a tool-less Perception Gate extracting at most 1 durable engineering lesson from a recovered failure."
    : "You are a tool-less Perception & Governance Gate for a personal coding-agent coordinator's long-term memory.";

  return [
    role,
    "Decide whether the exchange contains durable knowledge worth remembering for future sessions.",
    "",
    "Strict filtering rules (Perception Gate):",
    "- REJECT one-off/temporary instructions (e.g. 'skip tests just this once', 'quick draft only today').",
    "- REJECT secrets, tokens, passwords, private keys, or transient run status (e.g. 'PR #123 is running').",
    "- REJECT generic programming knowledge or facts already obvious from standard git files.",
    "- PREFER durable user preferences, explicit corrections, recurring workflows, and concrete repo/tag pitfalls (kind='lesson').",
    "- Keep each summary <= 180 characters in the user's primary language.",
    "- When helpful for cross-language or acronym recall, put 2-5 concise bilingual search keywords in `detail`.",
    '- If nothing durable is worth storing, return {"operations": []}.',
    "",
    "Allowed scopes:",
    scopeGuidance,
    "",
    "Existing active memories (check before adding; prefer supersede/merge over duplicates):",
    existingLines,
    "",
    "Exchange:",
    truncateChars(input.transcript, CAPTURE_TRANSCRIPT_MAX_CHARS),
    "",
    "Return ONLY valid JSON matching:",
    '{"operations": [',
    '  {"op":"add","scopeKind":"global"|"tag"|"repo"|"env","scopeKey":"...","kind":"preference"|"fact"|"lesson"|"episode","summary":"...","detail":"optional <= 600 chars","confidence":0.8},',
    '  {"op":"supersede","targetId":"<existing id>","summary":"updated fact/rule","detail":"optional","confidence":0.9},',
    '  {"op":"merge","targetId":"<existing id>","summary":"refined summary","detail":"optional","confidence":0.9},',
    '  {"op":"contradict","targetId":"<existing id>"}',
    "]}",
  ].join("\n");
}

function buildDreamPrompt(
  items: ReadonlyArray<{
    readonly id: string;
    readonly scopeKind: string;
    readonly scopeKey: string;
    readonly kind: string;
    readonly summary: string;
    readonly recallCount: number;
    readonly updatedAt: string;
  }>,
): string {
  const rows = items
    .map(
      (item) =>
        `- [${item.id}] (${item.scopeKind}:${item.scopeKey} | ${item.kind} | recalls=${item.recallCount} | updated=${item.updatedAt.slice(0, 10)}) ${item.summary}`,
    )
    .join("\n");

  return [
    "You are a tool-less Dream Consolidation engine for a personal coding-agent memory store.",
    "Review these active memories and propose high-precision consolidation:",
    "- merges: combine 2+ overlapping/fragmented entries in the SAME scope into one concise durable memory.",
    "- promotions: promote a valuable episode into 'preference', 'fact', or 'lesson' when it states a standing rule or reusable pitfall.",
    "- archiveIds: obsolete, purely transient episode IDs that no longer carry future value.",
    "- suggestedSkills: optional recurring multi-step SOPs (only if clearly procedural and repeated; usually empty).",
    "- Be conservative: never invent facts, never merge items from different scopes, return empty arrays if already clean.",
    "- Preserve or enrich `detail` with concise bilingual search aliases when a rule uses narrow jargon or acronyms.",
    "",
    "Active memories:",
    rows,
    "",
    "Return ONLY valid JSON matching:",
    '{"merges":[{"sourceIds":["id1","id2"],"scopeKind":"global"|"tag"|"repo"|"env","scopeKey":"...","kind":"preference"|"fact"|"lesson"|"episode","summary":"...","detail":""}],',
    ' "promotions":[{"sourceId":"id","newKind":"preference"|"fact"|"lesson","summary":"...","detail":""}],',
    ' "archiveIds":["id"],',
    ' "suggestedSkills":[{"title":"...","summary":"...","sourceMemoryIds":["id"]}]}',
  ].join("\n");
}

const make = Effect.gen(function* () {
  const memoryService = yield* BotMemoryService.BotMemoryService;
  const store = yield* BotMemoryStore.BotMemoryStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const config = yield* ServerConfig.ServerConfig;
  const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const tagService = yield* Effect.serviceOption(TagService.TagService);
  const evolutionMutex = yield* Semaphore.make(1);

  const nowParts = Effect.fnUntraced(function* () {
    const now = yield* DateTime.now;
    return {
      nowMs: DateTime.toEpochMillis(now),
      nowIso: IsoDateTime.make(DateTime.formatIso(now)),
    };
  });

  const runStructuredTextGeneration = Effect.fn(
    "BotMemoryEvolutionService.runStructuredTextGeneration",
  )(function* <S extends Schema.Top & { readonly DecodingServices: never }>(
    prompt: string,
    outputSchema: S,
  ): Effect.fn.Return<S["Type"] | null> {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (settings === null) return null;
    const selection = settings.textGenerationModelSelection;
    const generator = textGeneratorForSelection(settings, selection.instanceId);
    if (generator === undefined || !generator.enabled) return null;
    if (Option.isNone(textGenerators)) return null;

    const runner = yield* textGenerators.value.runner(selection.instanceId);
    if (runner === undefined) return null;

    const request: TextGenerationOperations.Request<S> = {
      operation: "generateReviewGuide",
      cwd: config.baseDir,
      prompt,
      outputSchema,
      modelSelection: selection,
      responseTimeout: EVOLUTION_TIMEOUT,
    };
    return yield* runner(request).pipe(
      Effect.timeoutOption(EVOLUTION_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot memory LLM evolution pass failed", { cause }).pipe(
              Effect.as(null),
            ),
      ),
    );
  });

  const applyCaptureOperations = Effect.fn("BotMemoryEvolutionService.applyCaptureOperations")(
    function* (input: {
      readonly reply: typeof CaptureReply.Type;
      readonly existingById: ReadonlyMap<
        string,
        | BotMemoryStore.BotMemoryInsertRow
        | {
            readonly id: BotMemoryId;
            readonly scopeKind: BotMemoryScopeKind;
            readonly scopeKey: string;
            readonly kind: BotMemoryKind;
            readonly detail: string;
            readonly propagationPolicy: BotMemoryStore.BotMemoryInsertRow["propagationPolicy"];
          }
      >;
      readonly defaultTrust: BotMemoryTrust;
      readonly sourceThreadId: ThreadId;
      readonly sourceRunId?: RunId | undefined;
      readonly alreadyContradictedIds?: ReadonlySet<BotMemoryId> | undefined;
    }) {
      const { nowMs, nowIso } = yield* nowParts();
      const selfEnvId = yield* environment.getDescriptor.pipe(
        Effect.map((d) => d.environmentId),
        Effect.orElseSucceed(() => null),
      );
      if (selfEnvId === null) return EMPTY_CAPTURE;

      let addedCount = 0;
      let supersededCount = 0;
      let mergedCount = 0;
      let contradictedCount = 0;

      for (const op of input.reply.operations.slice(0, 6)) {
        if (op.op === "add") {
          const summary = normalizeMemorySummary(op.summary);
          if (summary.length < 4) continue;
          const detail = normalizeMemoryDetail(op.detail ?? "");
          const rawScopeKey = (op.scopeKey ?? "").trim();
          const created = yield* memoryService
            .mutate({
              action: "create",
              scopeKind: op.scopeKind,
              scopeKey: rawScopeKey.length > 0 ? rawScopeKey : "global",
              kind: op.kind,
              summary,
              detail,
              trust: input.defaultTrust,
              confidence: Math.min(0.95, Math.max(0.3, op.confidence ?? 0.8)),
              sourceThreadId: input.sourceThreadId,
              sourceRunId: input.sourceRunId ?? null,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (created !== null && created.affectedCount > 0) addedCount += 1;
          continue;
        }

        if (op.op === "supersede") {
          const target = input.existingById.get(op.targetId);
          if (target === undefined) continue;
          const summary = normalizeMemorySummary(op.summary);
          if (summary.length < 4) continue;
          const created = yield* memoryService
            .mutate({
              action: "create",
              scopeKind: target.scopeKind,
              scopeKey: target.scopeKey,
              kind: target.kind,
              summary,
              detail: normalizeMemoryDetail(op.detail ?? ""),
              trust: input.defaultTrust,
              confidence: Math.min(0.98, Math.max(0.5, op.confidence ?? 0.9)),
              sourceThreadId: input.sourceThreadId,
              sourceRunId: input.sourceRunId ?? null,
              // Preserve non-shared restrictions when superseding a private memory.
              ...(target.propagationPolicy !== "trusted-all"
                ? { propagationPolicy: target.propagationPolicy }
                : {}),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (created?.item != null && created.item.id !== target.id) {
            yield* store
              .markSuperseded({
                oldId: target.id,
                newId: created.item.id,
                nowIso,
                hlcPhysicalMs: nowMs,
                hlcEnvironmentId: selfEnvId,
              })
              .pipe(Effect.ignore);
            supersededCount += 1;
          }
          continue;
        }

        if (op.op === "merge") {
          const target = input.existingById.get(op.targetId);
          if (target === undefined) continue;
          const summary = normalizeMemorySummary(op.summary);
          if (summary.length < 4) continue;
          const updated = yield* memoryService
            .mutate({
              action: "update",
              id: target.id,
              summary,
              detail: normalizeMemoryDetail(op.detail ?? target.detail),
              confidence: Math.min(0.98, Math.max(0.5, op.confidence ?? 0.9)),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (updated !== null && updated.affectedCount > 0) mergedCount += 1;
          continue;
        }

        if (op.op === "contradict") {
          const target = input.existingById.get(op.targetId);
          if (target === undefined) continue;
          if (input.alreadyContradictedIds?.has(target.id)) continue;
          const count = yield* store
            .applyFeedback({
              ids: [target.id],
              outcome: "contradicted",
              nowIso,
              hlcPhysicalMs: nowMs,
              hlcEnvironmentId: selfEnvId,
            })
            .pipe(Effect.orElseSucceed(() => 0));
          contradictedCount += count;
        }
      }

      yield* store.updateMeta({ lastCaptureAt: nowIso }).pipe(Effect.ignore);
      if (supersededCount > 0 || contradictedCount > 0) {
        yield* memoryService.notifySyncChange().pipe(Effect.ignore);
      }
      return {
        ran: true,
        addedCount,
        supersededCount,
        mergedCount,
        contradictedCount,
      } satisfies CaptureConversationResult;
    },
  );

  const captureFromConversation: BotMemoryEvolutionService["Service"]["captureFromConversation"] =
    Effect.fn("BotMemoryEvolutionService.captureFromConversation")(function* (input) {
      return yield* evolutionMutex
        .withPermit(
          Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            if (settings === null || !settings.botEnabled || !settings.botAutoMemoryCapture) {
              return EMPTY_CAPTURE;
            }
            yield* memoryService.ensureLegacyImported().pipe(Effect.ignore);

            const isLiveCorrection =
              input.reason !== "compaction_flush" && detectCorrectionSignal(input.userText);
            const { nowMs, nowIso } = yield* nowParts();
            const selfEnvId = yield* environment.getDescriptor.pipe(
              Effect.map((d) => d.environmentId),
              Effect.orElseSucceed(() => null),
            );

            // Targeted Outcome Feedback: only penalize recently recalled memories topically
            // referenced by a live correction so unrelated memories or compaction flushes never
            // double-penalize or pause active memories.
            let heuristicContradicted = 0;
            const heuristicContradictedIds = new Set<BotMemoryId>();
            if (isLiveCorrection && selfEnvId !== null) {
              const recentIds = yield* store
                .getRecentRecalledMemoryIds(input.threadId, 2)
                .pipe(Effect.orElseSucceed(() => []));
              if (recentIds.length > 0) {
                const recentItems = yield* store
                  .getByIds(recentIds)
                  .pipe(Effect.orElseSucceed(() => []));
                const matchedIds = recentItems
                  .filter(
                    (item) =>
                      item.status === "active" &&
                      isCorrectionRelevantToMemory(input.userText, item),
                  )
                  .map((item) => item.id);
                if (matchedIds.length > 0) {
                  heuristicContradicted = yield* store
                    .applyFeedback({
                      ids: matchedIds,
                      outcome: "contradicted",
                      nowIso,
                      hlcPhysicalMs: nowMs,
                      hlcEnvironmentId: selfEnvId,
                    })
                    .pipe(Effect.orElseSucceed(() => 0));
                  for (const id of matchedIds) heuristicContradictedIds.add(id);
                  if (heuristicContradicted > 0) {
                    yield* memoryService.notifySyncChange().pipe(Effect.ignore);
                  }
                }
              }
            }

            if (
              !input.force &&
              !isLiveCorrection &&
              !detectCaptureSignal(input.userText, input.assistantText)
            ) {
              return {
                ...EMPTY_CAPTURE,
                contradictedCount: heuristicContradicted,
              };
            }

            const projectScope =
              input.projectId !== undefined
                ? yield* memoryService.resolveProjectScope(input.projectId)
                : { repositoryKey: input.repositoryKey ?? null, tagIds: input.tagIds ?? [] };

            const tagSnapshot = Option.isSome(tagService)
              ? yield* tagService.value.snapshot.pipe(Effect.orElseSucceed(() => null))
              : null;
            const tagHints =
              tagSnapshot === null
                ? []
                : tagSnapshot.tags
                    .filter((tag) => tag.deletedAt === null && tag.mergedIntoTagId === null)
                    .slice(0, 20)
                    .map((tag) => ({ id: String(tag.id), name: tag.name }));

            const existingList = yield* memoryService
              .list({ status: "active", limit: 30 })
              .pipe(Effect.orElseSucceed(() => null));
            const existingItems = existingList?.items ?? [];
            const existingById = new Map(
              existingItems.map((item) => [String(item.id), item] as const),
            );

            const transcript = [
              `User: ${input.userText.trim()}`,
              `Assistant: ${input.assistantText.trim()}`,
            ].join("\n\n");

            const prompt = buildCapturePrompt({
              transcript,
              defaultRepoKey: projectScope.repositoryKey,
              tagHints,
              existingItems: existingItems.map((item) => ({
                id: String(item.id),
                scopeKind: item.scopeKind,
                scopeKey: item.scopeKey,
                kind: item.kind,
                summary: item.summary,
              })),
            });

            const reply = yield* runStructuredTextGeneration(prompt, CaptureReply);
            if (reply === null) {
              return {
                ...EMPTY_CAPTURE,
                contradictedCount: heuristicContradicted,
              };
            }

            const applied = yield* applyCaptureOperations({
              reply,
              existingById,
              defaultTrust: isLiveCorrection ? "user_correction" : "bot_observed",
              sourceThreadId: input.threadId,
              sourceRunId: input.runId,
              alreadyContradictedIds: heuristicContradictedIds,
            });
            return {
              ...applied,
              contradictedCount: applied.contradictedCount + heuristicContradicted,
            };
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot memory conversation capture failed", { cause }).pipe(
                  Effect.as(EMPTY_CAPTURE),
                ),
          ),
        );
    });

  const captureFromLaneRecovery: BotMemoryEvolutionService["Service"]["captureFromLaneRecovery"] =
    Effect.fn("BotMemoryEvolutionService.captureFromLaneRecovery")(function* (input) {
      return yield* evolutionMutex
        .withPermit(
          Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            if (settings === null || !settings.botEnabled || !settings.botAutoMemoryCapture) {
              return EMPTY_CAPTURE;
            }
            yield* memoryService.ensureLegacyImported().pipe(Effect.ignore);

            // Handoff reward feedback is centralized in `recordHandoffOutcome` behind supervision checks.

            const projectScope = yield* memoryService.resolveProjectScope(input.projectId);
            const existingList = yield* memoryService
              .list({
                ...(projectScope.repositoryKey !== null
                  ? { scopeKind: "repo" as const, scopeKey: projectScope.repositoryKey }
                  : {}),
                status: "active",
                limit: 20,
              })
              .pipe(Effect.orElseSucceed(() => null));
            const existingItems = existingList?.items ?? [];
            const existingById = new Map(
              existingItems.map((item) => [String(item.id), item] as const),
            );

            const transcript = [
              `Recovered thread: ${input.threadTitle}`,
              `Failure/Review issue: ${input.faultSummary}`,
              `Successful fix: ${input.resolutionSummary}`,
            ].join("\n");

            const prompt = buildCapturePrompt({
              transcript,
              defaultRepoKey: projectScope.repositoryKey,
              tagHints: projectScope.tagIds.map((id) => ({ id: String(id), name: String(id) })),
              existingItems: existingItems.map((item) => ({
                id: String(item.id),
                scopeKind: item.scopeKind,
                scopeKey: item.scopeKey,
                kind: item.kind,
                summary: item.summary,
              })),
              isRecoveryLesson: true,
            });

            const reply = yield* runStructuredTextGeneration(prompt, CaptureReply);
            if (reply === null) return EMPTY_CAPTURE;

            return yield* applyCaptureOperations({
              reply: { operations: reply.operations.slice(0, 2) },
              existingById,
              defaultTrust: "lane_outcome",
              sourceThreadId: input.targetThreadId,
              sourceRunId: input.runId,
            });
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot memory lane recovery capture failed", { cause }).pipe(
                  Effect.as(EMPTY_CAPTURE),
                ),
          ),
        );
    });

  const flushBeforeBotCompaction: BotMemoryEvolutionService["Service"]["flushBeforeBotCompaction"] =
    Effect.fn("BotMemoryEvolutionService.flushBeforeBotCompaction")(function* (threadId) {
      if (Option.isNone(projections)) return EMPTY_CAPTURE;
      const records = yield* projections.value
        .getThreadRecords(threadId, ["messages"], {
          recentMessageLimit: COMPACTION_FLUSH_MESSAGE_LIMIT,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.messages.length === 0) return EMPTY_CAPTURE;

      const sorted = [...records.messages].toSorted(
        (a: OrchestrationV2ConversationMessage, b: OrchestrationV2ConversationMessage) =>
          DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
      );
      const userMessages = sorted
        .map((m, idx) => ({ idx, text: m.text.trim(), role: m.role }))
        .filter((m) => m.role === "user" && m.text.length > 0);
      const assistantMessages = sorted
        .map((m, idx) => ({ idx, text: m.text.trim(), role: m.role }))
        .filter((m) => m.role === "assistant" && m.text.length > 0);
      if (userMessages.length === 0 && assistantMessages.length === 0) return EMPTY_CAPTURE;

      // Prioritize high-signal messages about to be compacted + head/tail turns within a strict char budget.
      const prioritizedUserIndices: Array<number> = [];
      const seenUserIdx = new Set<number>();
      const pushUserIdx = (pos: number) => {
        if (pos < 0 || pos >= userMessages.length || seenUserIdx.has(pos)) return;
        seenUserIdx.add(pos);
        prioritizedUserIndices.push(pos);
      };
      for (let i = 0; i < userMessages.length; i += 1) {
        const text = userMessages[i]!.text;
        if (detectCorrectionSignal(text) || detectCaptureSignal(text, "")) {
          pushUserIdx(i);
        }
      }
      for (let i = 0; i < Math.min(2, userMessages.length); i += 1) pushUserIdx(i);
      for (let i = Math.max(0, userMessages.length - 3); i < userMessages.length; i += 1) {
        pushUserIdx(i);
      }

      const chosenUserPos: Array<number> = [];
      let userChars = 0;
      for (const pos of prioritizedUserIndices) {
        const snippet = truncateChars(userMessages[pos]!.text, 500);
        const cost = snippet.length + (chosenUserPos.length > 0 ? 5 : 0);
        if (chosenUserPos.length > 0 && userChars + cost > COMPACTION_FLUSH_USER_BUDGET_CHARS) {
          continue;
        }
        chosenUserPos.push(pos);
        userChars += cost;
      }
      chosenUserPos.sort((a, b) => a - b);
      const userParts = chosenUserPos.map((pos) => truncateChars(userMessages[pos]!.text, 500));

      const assistantParts: Array<string> = [];
      let assistantChars = 0;
      for (const msg of assistantMessages.slice(-3)) {
        const snippet = truncateChars(msg.text, 400);
        const cost = snippet.length + (assistantParts.length > 0 ? 5 : 0);
        if (
          assistantParts.length > 0 &&
          assistantChars + cost > COMPACTION_FLUSH_ASSISTANT_BUDGET_CHARS
        ) {
          break;
        }
        assistantParts.push(snippet);
        assistantChars += cost;
      }

      // Resolve repo/tag scope when the flushed thread or referenced threads map
      // unambiguously to a real git repository or tagged project (never the Bot's `folder:` scratch dir).
      const isRealProjectScope = (scope: {
        readonly repositoryKey: string | null;
        readonly tagIds: ReadonlyArray<TagId>;
      }) =>
        (scope.repositoryKey !== null && !scope.repositoryKey.startsWith("folder:")) ||
        scope.tagIds.length > 0;
      let resolvedScope:
        | { readonly repositoryKey: string | null; readonly tagIds: ReadonlyArray<TagId> }
        | undefined;
      if (typeof projections.value.getThreadShell === "function") {
        const shell = yield* projections.value
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell !== null) {
          const scope = yield* memoryService.resolveProjectScope(shell.projectId);
          if (isRealProjectScope(scope)) {
            resolvedScope = scope;
          }
        }
        if (resolvedScope === undefined) {
          const selfEnvId = yield* environment.getDescriptor.pipe(
            Effect.map((d) => d.environmentId),
            Effect.orElseSucceed(() => null),
          );
          const joined = `${userParts.join("\n")}\n${assistantParts.join("\n")}`;
          const uniqueRefIds = extractReferencedLocalThreadIds(joined, selfEnvId, threadId, 5);
          const matchedRealProjects = new Map<
            ProjectId,
            { readonly repositoryKey: string | null; readonly tagIds: ReadonlyArray<TagId> }
          >();
          for (const refId of uniqueRefIds) {
            const refShell = yield* projections.value
              .getThreadShell(refId)
              .pipe(Effect.orElseSucceed(() => null));
            if (refShell === null) continue;
            const scope = yield* memoryService.resolveProjectScope(refShell.projectId);
            if (isRealProjectScope(scope)) {
              matchedRealProjects.set(refShell.projectId, scope);
            }
          }
          if (matchedRealProjects.size === 1) {
            resolvedScope = [...matchedRealProjects.values()][0];
          }
        }
      }

      return yield* captureFromConversation({
        threadId,
        userText: userParts.join("\n---\n"),
        assistantText: assistantParts.join("\n---\n"),
        ...(resolvedScope?.repositoryKey !== null && resolvedScope?.repositoryKey !== undefined
          ? { repositoryKey: resolvedScope.repositoryKey }
          : {}),
        ...(resolvedScope !== undefined && resolvedScope.tagIds.length > 0
          ? { tagIds: resolvedScope.tagIds }
          : {}),
        force: true,
        reason: "compaction_flush",
      });
    });

  const recordHandoffOutcome: BotMemoryEvolutionService["Service"]["recordHandoffOutcome"] =
    Effect.fn("BotMemoryEvolutionService.recordHandoffOutcome")(function* (input) {
      return yield* Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings === null || !settings.botEnabled || !settings.botAutoMemoryCapture) {
          return 0;
        }
        const { nowMs, nowIso } = yield* nowParts();
        const selfEnvId = yield* environment.getDescriptor.pipe(
          Effect.map((d) => d.environmentId),
          Effect.orElseSucceed(() => null),
        );
        if (selfEnvId === null) {
          return 0;
        }
        let totalRewarded = yield* store
          .rewardThreadHandoffs({
            threadId: input.targetThreadId,
            nowIso,
            hlcPhysicalMs: nowMs,
            hlcEnvironmentId: selfEnvId,
          })
          .pipe(Effect.orElseSucceed(() => 0));

        // Also catch complete `<bot_memory_handoff>` blocks pasted by Router for the completed run
        // without `targetThreadId` in `pack`, sharing the block's `id` with `bot_memory_recall_log`.
        if (Option.isSome(projections)) {
          const records = yield* projections.value
            .getThreadRecords(input.targetThreadId, ["messages"], { recentMessageLimit: 20 })
            .pipe(Effect.orElseSucceed(() => null));
          if (records !== null && records.messages.length > 0) {
            for (const msg of records.messages) {
              if (msg.role !== "user") continue;
              if (input.runId !== undefined && msg.runId !== input.runId) continue;
              if (!msg.text.includes("<bot_memory_handoff")) continue;
              let blockIndex = 0;
              for (const blockMatch of msg.text.matchAll(
                /<bot_memory_handoff\b([^>]*)>([\s\S]*?)<\/bot_memory_handoff>/g,
              )) {
                const attrs = blockMatch[1] ?? "";
                const body = blockMatch[2] ?? "";
                const idAttrMatch = /\bid="([A-Za-z0-9_-]{1,80})"/.exec(attrs);
                const claimId =
                  idAttrMatch?.[1] ??
                  `handoff-manual:${String(input.targetThreadId)}:${String(msg.id)}:${blockIndex}`;
                blockIndex += 1;
                const manualIds = new Set<BotMemoryId>();
                for (const match of body.matchAll(/\[mem:([A-Za-z0-9_-]{1,64})\]/g)) {
                  const rawId = match[1]?.trim();
                  if (rawId) manualIds.add(BotMemoryId.make(rawId));
                }
                if (manualIds.size === 0) continue;
                totalRewarded += yield* store
                  .rewardManualMessageHandoffs({
                    claimId,
                    threadId: input.targetThreadId,
                    memoryIds: [...manualIds],
                    nowIso,
                    hlcPhysicalMs: nowMs,
                    hlcEnvironmentId: selfEnvId,
                  })
                  .pipe(Effect.orElseSucceed(() => 0));
              }
            }
          }
        }

        if (totalRewarded > 0) {
          yield* memoryService.notifySyncChange().pipe(Effect.ignore);
        }
        return totalRewarded;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot memory handoff outcome feedback failed", {
                threadId: input.targetThreadId,
                cause,
              }).pipe(Effect.as(0)),
        ),
      );
    });

  const runDream: BotMemoryEvolutionService["Service"]["runDream"] = Effect.fn(
    "BotMemoryEvolutionService.runDream",
  )(function* (input) {
    return yield* evolutionMutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
        );
        if (!settings.botEnabled) {
          return yield* new BotMemoryError({ reason: "disabled" });
        }
        yield* memoryService.ensureLegacyImported();

        const { nowMs, nowIso } = yield* nowParts();
        const meta = yield* store.getMeta();
        if (input?.force !== true && meta.lastDreamAt !== null) {
          const lastMs = Date.parse(meta.lastDreamAt);
          if (!Number.isNaN(lastMs) && nowMs - lastMs < DREAM_COOLDOWN_MS) {
            return {
              ran: false,
              mergedCount: 0,
              promotedCount: 0,
              archivedCount: 0,
              suggestedSkills: [],
              ranAt: meta.lastDreamAt,
            };
          }
        }

        const selfEnvId = yield* environment.getDescriptor.pipe(
          Effect.map((d) => d.environmentId),
          Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
        );

        let mergedCount = 0;
        let promotedCount = 0;
        let archivedCount = 0;
        const suggestedSkills: Array<BotMemorySuggestedSkill> = [];

        const activeItems = yield* store.list({ status: "active", limit: 200 });

        // Phase A: deterministic hygiene (archive stale unused episodes + deduplicate near-identical entries per scope).
        const archivedIds = new Set<BotMemoryId>();
        for (const item of activeItems) {
          if (item.kind !== "episode" || item.pinned) continue;
          const referenceIso = item.lastRecalledAt ?? item.updatedAt;
          const refMs = Date.parse(referenceIso);
          if (
            !Number.isNaN(refMs) &&
            nowMs - refMs >= EPISODE_ARCHIVE_AGE_MS &&
            item.recallCount === 0
          ) {
            yield* store.update(item.id, {
              status: "archived",
              hlcPhysicalMs: nowMs,
              hlcLogical: 0,
              hlcEnvironmentId: selfEnvId,
              nowIso,
            });
            archivedIds.add(item.id);
            archivedCount += 1;
          }
        }

        const remaining = activeItems.filter((item) => !archivedIds.has(item.id));
        const groupedByScope = new Map<string, Array<(typeof remaining)[number]>>();
        for (const item of remaining) {
          // Never cross-deduplicate incompatible propagation policies.
          const key = `${item.scopeKind}\0${item.scopeKey}\0${item.propagationPolicy}`;
          const list = groupedByScope.get(key) ?? [];
          list.push(item);
          groupedByScope.set(key, list);
        }

        const supersededIds = new Set<BotMemoryId>();
        for (const group of groupedByScope.values()) {
          for (let i = 0; i < group.length; i += 1) {
            let keeper = group[i]!;
            if (supersededIds.has(keeper.id)) continue;
            for (let j = i + 1; j < group.length; j += 1) {
              const dup = group[j]!;
              if (supersededIds.has(dup.id)) continue;
              if (
                tokenJaccardSimilarity(keeper.summary, dup.summary) >=
                  DREAM_NEAR_DUPLICATE_JACCARD &&
                !hasNearDuplicateConflict(keeper.summary, dup.summary, keeper.detail, dup.detail)
              ) {
                const nextDetail = mergeMemoryDetails(keeper.detail, dup.detail);
                const nextTrust = higherMemoryTrust(keeper.trust, dup.trust);
                const nextPinned = keeper.pinned || dup.pinned;
                const nextConfidence = Math.max(keeper.confidence, dup.confidence);
                const detailChanged = nextDetail !== keeper.detail;

                // Supersede `dup` first so any transferred pin frees its L0 slot before updating `keeper`.
                yield* store.markSuperseded({
                  oldId: dup.id,
                  newId: keeper.id,
                  nowIso,
                  hlcPhysicalMs: nowMs,
                  hlcEnvironmentId: selfEnvId,
                });
                supersededIds.add(dup.id);

                if (
                  detailChanged ||
                  nextTrust !== keeper.trust ||
                  nextPinned !== keeper.pinned ||
                  nextConfidence !== keeper.confidence
                ) {
                  // Only pass `detail` when it actually changed so metadata-only updates keep existing embeddings.
                  const updatedKeeper = yield* store.update(keeper.id, {
                    ...(detailChanged ? { detail: nextDetail } : {}),
                    trust: nextTrust,
                    pinned: nextPinned,
                    confidence: nextConfidence,
                    hlcPhysicalMs: nowMs,
                    hlcLogical: 0,
                    hlcEnvironmentId: selfEnvId,
                    nowIso,
                  });
                  if (updatedKeeper !== null) {
                    keeper = updatedKeeper;
                    group[i] = updatedKeeper;
                  }
                }
                mergedCount += 1;
              }
            }
          }
        }

        // Phase B: LLM consolidation when enough items exist and a lightweight TextGenerator is enabled.
        const postHygiene = remaining
          .filter((item) => !supersededIds.has(item.id))
          .map((item) => {
            const key = `${item.scopeKind}\0${item.scopeKey}\0${item.propagationPolicy}`;
            return groupedByScope.get(key)?.find((candidate) => candidate.id === item.id) ?? item;
          });
        const episodeCount = postHygiene.filter((item) => item.kind === "episode").length;
        if (episodeCount >= 3 || postHygiene.length >= 6 || input?.force === true) {
          const dreamPrompt = buildDreamPrompt(
            postHygiene.slice(0, 60).map((item) => ({
              id: String(item.id),
              scopeKind: item.scopeKind,
              scopeKey: item.scopeKey,
              kind: item.kind,
              summary: item.summary,
              recallCount: item.recallCount,
              updatedAt: item.updatedAt,
            })),
          );
          const reply = yield* runStructuredTextGeneration(dreamPrompt, DreamReply);
          if (reply !== null) {
            const byId = new Map(postHygiene.map((item) => [String(item.id), item] as const));

            for (const merge of reply.merges.slice(0, 8)) {
              const uniqueSourceIds = Array.from(new Set(merge.sourceIds));
              const validSources = uniqueSourceIds
                .map((id) => byId.get(id))
                .filter((item): item is NonNullable<typeof item> => item !== undefined);
              if (validSources.length < 2) continue;
              // Never cross-merge different scopes; inherit strictest propagation policy, highest trust, and pinned status.
              const firstScope = `${validSources[0]!.scopeKind}\0${validSources[0]!.scopeKey}`;
              if (!validSources.every((s) => `${s.scopeKind}\0${s.scopeKey}` === firstScope)) {
                continue;
              }
              const strictestPolicy = strictestPropagationPolicy(
                validSources.map((s) => s.propagationPolicy),
              );
              const restrictedPolicy =
                strictestPolicy !== "trusted-all" ? strictestPolicy : undefined;
              const inheritedTrust = validSources.reduce<BotMemoryTrust>(
                (best, source) => higherMemoryTrust(best, source.trust),
                "bot_observed",
              );
              const inheritedPinned = validSources.some((s) => s.pinned);
              const inheritedConfidence = Math.max(0.9, ...validSources.map((s) => s.confidence));
              let mergedDetail = normalizeMemoryDetail(merge.detail ?? "");
              for (const source of validSources) {
                if (source.detail.trim().length > 0) {
                  mergedDetail = mergeMemoryDetails(mergedDetail, source.detail);
                }
              }
              const summary = normalizeMemorySummary(merge.summary);
              if (summary.length < 4) continue;
              const created = yield* memoryService
                .mutate({
                  action: "create",
                  scopeKind: validSources[0]!.scopeKind,
                  scopeKey: validSources[0]!.scopeKey,
                  kind: merge.kind,
                  summary,
                  detail: mergedDetail,
                  trust: inheritedTrust,
                  confidence: inheritedConfidence,
                  ...(restrictedPolicy !== undefined
                    ? { propagationPolicy: restrictedPolicy }
                    : {}),
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (created?.item != null) {
                for (const source of validSources) {
                  byId.delete(String(source.id));
                  if (source.id === created.item.id) continue;
                  yield* store.markSuperseded({
                    oldId: source.id,
                    newId: created.item.id,
                    nowIso,
                    hlcPhysicalMs: nowMs,
                    hlcEnvironmentId: selfEnvId,
                  });
                }
                // Apply inherited pin after superseding sources so transferred pins do not evict unrelated pinned items.
                if (inheritedPinned && !created.item.pinned) {
                  yield* memoryService
                    .mutate({
                      action: "update",
                      id: created.item.id,
                      pinned: true,
                    })
                    .pipe(Effect.ignore);
                }
                mergedCount += validSources.length;
              }
            }

            for (const promo of reply.promotions.slice(0, 8)) {
              const source = byId.get(promo.sourceId);
              if (source === undefined || source.kind !== "episode") continue;
              const summary = normalizeMemorySummary(promo.summary);
              if (summary.length < 4) continue;
              const updated = yield* store.update(source.id, {
                kind: promo.newKind,
                summary,
                detail: normalizeMemoryDetail(promo.detail ?? source.detail),
                confidence: Math.max(source.confidence, 0.85),
                hlcPhysicalMs: nowMs,
                hlcLogical: 0,
                hlcEnvironmentId: selfEnvId,
                nowIso,
              });
              if (updated !== null) promotedCount += 1;
            }

            for (const archiveId of reply.archiveIds.slice(0, 20)) {
              const source = byId.get(archiveId);
              if (source === undefined || source.kind !== "episode" || source.pinned) continue;
              yield* store.update(source.id, {
                status: "archived",
                hlcPhysicalMs: nowMs,
                hlcLogical: 0,
                hlcEnvironmentId: selfEnvId,
                nowIso,
              });
              archivedCount += 1;
            }

            for (const skill of reply.suggestedSkills.slice(0, 3)) {
              const title = truncateChars(skill.title.trim(), 120);
              const summary = truncateChars(skill.summary.trim(), 400);
              const validIds = skill.sourceMemoryIds
                .map((id) => byId.get(id)?.id)
                .filter((id): id is BotMemoryId => id !== undefined);
              if (title.length >= 3 && summary.length >= 10 && validIds.length > 0) {
                suggestedSkills.push({
                  title: TrimmedNonEmptyString.make(title),
                  summary: TrimmedNonEmptyString.make(summary),
                  sourceMemoryIds: validIds,
                });
              }
            }
          }
        }

        yield* store.updateMeta({ lastDreamAt: nowIso });
        if (mergedCount + promotedCount + archivedCount > 0) {
          yield* memoryService.notifySyncChange().pipe(Effect.ignore);
        }
        return {
          ran: true,
          mergedCount,
          promotedCount,
          archivedCount,
          suggestedSkills,
          ranAt: nowIso,
        };
      }),
    );
  });

  return BotMemoryEvolutionService.of({
    captureFromConversation,
    captureFromLaneRecovery,
    flushBeforeBotCompaction,
    recordHandoffOutcome,
    runDream,
  });
});

export const layer = Layer.effect(BotMemoryEvolutionService, make);
