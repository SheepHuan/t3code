import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_MAX_PINNED,
  BOT_MEMORY_PINNED_BUDGET_CHARS,
  BotMemoryError,
  BotMemoryId,
  DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import {
  HttpClient,
  type HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import * as TagStore from "../tags/TagStore.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as BotMemoryEmbeddingService from "./BotMemoryEmbeddingService.ts";
import * as BotMemoryEvolutionService from "./BotMemoryEvolutionService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import {
  formatPinnedL0Text,
  parseLegacyMemoryMarkdown,
  redactSensitiveMemoryText,
} from "./botMemoryScoring.ts";
import { cosineInt8, quantizeEmbeddingInt8 } from "./botMemoryVector.ts";

const ENV_ID = EnvironmentId.make("env:bot-memory-test");

function makeTestLayers(options?: {
  readonly settings?: Partial<ServerSettingsType>;
  readonly baseDir?: string;
  readonly runnerReply?: (prompt: string) => unknown;
  readonly localOnnxLoader?: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"];
  readonly httpClient?: HttpClient.HttpClient;
  readonly projectMap?: ReadonlyMap<
    ProjectId,
    {
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly repositoryIdentity?: {
        readonly canonicalKey: string;
        readonly origin: string | null;
      };
    }
  >;
  readonly messagesByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<{
      readonly id: MessageId;
      readonly role: "user" | "assistant";
      readonly text: string;
    }>
  >;
}) {
  const effectiveSettings: ServerSettingsType = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botAutoMemoryCapture: true,
    botThreadMemoryHandoff: "router_decides",
    textGenerators: {
      ...DEFAULT_SERVER_SETTINGS.textGenerators,
      "test-gen": {
        enabled: true,
        kind: "openaiCompatible",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeySecret: null,
        models: [{ slug: "fast-model", name: "Fast" }],
      },
    } as ServerSettingsType["textGenerators"],
    textGenerationModelSelection: {
      instanceId: "test-gen" as ServerSettingsType["textGenerationModelSelection"]["instanceId"],
      model: "fast-model",
    },
    ...options?.settings,
  };

  const baseDir = options?.baseDir ?? "/tmp/t3-bot-memory-test-nonexistent";

  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const settingsLayer = ServerSettings.layerTest(effectiveSettings);

  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: ENV_ID,
      label: "Test Host",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {},
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const projectLayer =
    options?.projectMap === undefined
      ? Layer.empty
      : Layer.succeed(ProjectService.ProjectService, {
          getById: (id: ProjectId) => {
            const found = options.projectMap!.get(id);
            if (found === undefined) return Effect.succeedNone;
            return Effect.succeedSome({
              ...found,
              title: String(id),
              repositoryIdentity: found.repositoryIdentity ?? null,
            });
          },
        } as unknown as ProjectService.ProjectService["Service"]);

  const textGenLayer =
    options?.runnerReply === undefined
      ? Layer.empty
      : Layer.succeed(TextGenerators.TextGenerators, {
          runner: () =>
            Effect.succeed((request: { readonly prompt: string }) =>
              Effect.succeed(options.runnerReply!(request.prompt)),
            ),
        } as unknown as TextGenerators.TextGenerators["Service"]);

  const projectionLayer =
    options?.messagesByThread === undefined
      ? Layer.empty
      : Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: (threadId: ThreadId) =>
            Effect.gen(function* () {
              const msgs = options.messagesByThread?.get(threadId) ?? [];
              const now = yield* DateTime.now;
              return {
                messages: msgs.map((m, i) => ({
                  id: m.id,
                  role: m.role,
                  text: m.text,
                  createdAt: DateTime.add(now, { seconds: i }),
                })),
              };
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const sqlite = SqlitePersistence.layerMemory;
  const tagLayer = TagService.layer.pipe(
    Layer.provide(TagStore.layer),
    Layer.provide(envLayer),
    Layer.provide(sqlite),
  );

  const embeddingLayer = BotMemoryEmbeddingService.layer.pipe(
    Layer.provide(
      options?.localOnnxLoader !== undefined
        ? Layer.succeed(BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader, options.localOnnxLoader)
        : Layer.empty,
    ),
    Layer.provide(
      options?.httpClient !== undefined
        ? Layer.succeed(HttpClient.HttpClient, options.httpClient)
        : Layer.empty,
    ),
    Layer.provide(settingsLayer),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
  );

  const storeLayer = BotMemoryStore.layer.pipe(Layer.provide(sqlite));
  const serviceLayer = BotMemoryService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(tagLayer),
    Layer.provideMerge(embeddingLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provide(envLayer),
    Layer.provide(configLayer),
    Layer.provide(projectLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  return BotMemoryEvolutionService.layer.pipe(
    Layer.provideMerge(serviceLayer),
    Layer.provide(settingsLayer),
    Layer.provide(envLayer),
    Layer.provide(configLayer),
    Layer.provide(textGenLayer),
    Layer.provide(projectionLayer),
    Layer.provide(NodeServices.layer),
  );
}

function makeSeededVector(seed: number, dim = 384): Float32Array {
  let state = seed >>> 0;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state / 0x80000000 - 1;
  }
  return out;
}

function float32Cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom <= 1e-12 ? 0 : dot / denom;
}

function makeBlockUnitVector(
  weights: ReadonlyArray<readonly [number, number]>,
  dim = 384,
  blockSize = 16,
): Float32Array {
  const out = new Float32Array(dim);
  const entry = 1 / Math.sqrt(blockSize);
  for (const [blockIndex, weight] of weights) {
    const start = blockIndex * blockSize;
    for (let i = 0; i < blockSize; i += 1) {
      out[start + i] = (out[start + i] ?? 0) + weight * entry;
    }
  }
  return out;
}

describe("BotMemoryService & BotMemoryEvolutionService", () => {
  it.effect(
    "isolates repo/tag scopes with 0% cross-repo leakage and supports CJK 2-char + short ASCII queries",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const tags = yield* TagService.TagService;

        const mobileTag = yield* tags.create({
          name: TrimmedNonEmptyString.make("Mobile"),
          color: "blue",
        });

        const repoA = "github.com/acme/alpha";
        const repoB = "github.com/acme/beta";

        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "PR 标题和正文默认使用简体中文，保持 conventional commit 前缀",
          pinned: true,
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: repoA,
          kind: "lesson",
          summary: "在 alpha 仓库跑类型和单测必须使用 vp run check，避免直接跑 vp check",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: repoB,
          kind: "lesson",
          summary: "beta 仓库发版前需要跳过旧版 Android 模拟器冷启动单测",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "tag",
          scopeKey: String(mobileTag.id),
          kind: "lesson",
          summary: "移动端验收时同一时间只允许一个会话占用 Android 模拟器 Pixel_API_36",
        });

        // Query inside repoA for CJK 2-char "单测": hits repoA lesson, MUST NOT leak repoB!
        const alphaUnitTest = yield* memory.search({
          query: "单测",
          repositoryKey: repoA,
          tagIds: [mobileTag.id],
        });
        assert.isTrue(alphaUnitTest.items.some((item) => item.scopeKey === repoA));
        assert.isFalse(alphaUnitTest.items.some((item) => item.scopeKey === repoB));

        // Query for short ASCII token "PR" + Chinese: hits global preference
        const prQuery = yield* memory.search({
          query: "PR 简体中文",
          repositoryKey: repoA,
        });
        assert.isTrue(prQuery.items.some((item) => item.summary.includes("简体中文")));

        // Query inside repoA + mobileTag for "Android 模拟器": hits tag lesson
        const tagQuery = yield* memory.search({
          query: "Android 模拟器",
          repositoryKey: repoA,
          tagIds: [mobileTag.id],
        });
        assert.isTrue(tagQuery.items.some((item) => item.scopeKind === "tag"));
        assert.isFalse(tagQuery.items.some((item) => item.scopeKey === repoB));

        // Unrelated small-talk query abstains cleanly with 0 results (no noise injection!)
        const smallTalk = yield* memory.search({
          query: "今天中午吃什么拉面",
          repositoryKey: repoA,
        });
        assert.strictEqual(smallTalk.items.length, 0);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "enforces L0 pin cap, handoff char/item budgets, off/router_decides/auto modes, and secret redaction",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;

        // Redacts secrets before storing
        const createdSecret = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "不要泄露 sk-1234567890abcdefghijklmnop 和 ghp_1234567890abcdefghij",
        });
        assert.isNotNull(createdSecret.item);
        assert.notInclude(createdSecret.item!.summary, "sk-1234567890");
        assert.notInclude(createdSecret.item!.summary, "ghp_1234567890");
        assert.include(createdSecret.item!.summary, "[REDACTED_API_KEY]");

        // Pin 7 distinct items -> hard cap keeps at most BOT_MEMORY_MAX_PINNED (5)
        const createdIds = [];
        for (let i = 1; i <= 7; i += 1) {
          const res = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: `核心铁律编号 ${i}：执行多仓库任务必须保持精简与边界清晰 (${"x".repeat(80)})`,
            pinned: true,
          });
          createdIds.push(res.item!.id);
        }

        const l0 = yield* memory.getL0Summary();
        assert.isAtMost(l0.pinnedItems.length, BOT_MEMORY_MAX_PINNED);
        const l0Text = formatPinnedL0Text(l0);
        assert.isAtMost(l0Text.length, BOT_MEMORY_PINNED_BUDGET_CHARS);

        // Router-selected handoff pack caps items and chars strictly
        const packed = yield* memory.packForHandoff({
          ids: createdIds.slice(0, 4),
          mode: "router_selected",
        });
        assert.isFalse(packed.disabled);
        assert.isAtMost(packed.itemCount, 4);
        assert.isAtMost(packed.charCount, BOT_MEMORY_HANDOFF_MAX_CHARS);
        assert.include(packed.block, "<bot_memory_handoff");
        assert.include(packed.block, 'trust="background"');

        // In router_decides mode, mode: "auto" stays disabled so threads are not silently bloated
        const autoAttempt = yield* memory.packForHandoff({
          query: "核心铁律编号",
          mode: "auto",
        });
        assert.isTrue(autoAttempt.disabled);
        assert.strictEqual(autoAttempt.block, "");
      }).pipe(
        Effect.provide(makeTestLayers({ settings: { botThreadMemoryHandoff: "router_decides" } })),
      ),
  );

  it.effect(
    "imports legacy MEMORY.md idempotently on first access while skipping starter placeholders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const botDir = path.join(tmpDir, "bot");
        yield* fs.makeDirectory(botDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(botDir, "MEMORY.md"),
          [
            "# Bot Memory",
            "",
            "Persistent coordination notes, user preferences, and active fleet context.",
            "",
            "## Preferences",
            "- (Record user communication preferences, default repositories, and conventions here.)",
            "- PR 评论保持简短直给",
            "",
            "## Lessons",
            "- 禁止在夜间发版后自动重启本机桌面端",
          ].join("\n"),
        );

        const testLayer = makeTestLayers({ baseDir: tmpDir });
        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const first = yield* memory.list({});
          assert.strictEqual(first.items.length, 2);
          assert.isTrue(
            first.items.some((i) => i.kind === "preference" && i.summary.includes("简短")),
          );
          assert.isTrue(
            first.items.some((i) => i.kind === "lesson" && i.summary.includes("桌面端")),
          );

          // Second call stays idempotent
          yield* memory.ensureLegacyImported();
          const second = yield* memory.list({});
          assert.strictEqual(second.items.length, 2);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "runs Perception Gate capture, write-time supersession, outcome feedback auto-pause, lane recovery capture, and Dream consolidation",
    () =>
      Effect.gen(function* () {
        const repoKey = "github.com/acme/t3code";
        const projectId = ProjectId.make("proj:t3code");
        const botThreadId = ThreadId.make("bot:main");
        const codingThreadId = ThreadId.make("thread:fix-1");

        let nextLlmReply: unknown = { operations: [] };
        const layer = makeTestLayers({
          runnerReply: () => nextLlmReply,
          projectMap: new Map([
            [
              projectId,
              {
                id: projectId,
                workspaceRoot: "/work/t3code",
                repositoryIdentity: { canonicalKey: repoKey, origin: `https://${repoKey}.git` },
              },
            ],
          ]),
          messagesByThread: new Map([
            [
              botThreadId,
              [
                {
                  id: MessageId.make("m1"),
                  role: "user",
                  text: "以后提交 PR 一律先跑 ponytail-review 且达到 0 P2+ 再进入验收",
                },
                {
                  id: MessageId.make("m2"),
                  role: "assistant",
                  text: "好的，已记住这条规范。",
                },
              ],
            ],
          ]),
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const store = yield* BotMemoryStore.BotMemoryStore;
          const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

          // 1) Initial memory captured via Perception Gate
          const oldPkgRule = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "前端包管理默认使用 npm install",
            trust: "bot_observed",
          });

          // 2) Write-time supersession when user changes preference
          nextLlmReply = {
            operations: [
              {
                op: "supersede",
                targetId: String(oldPkgRule.item!.id),
                summary: "前端包管理改用 vp / pnpm，不再使用 npm install",
                confidence: 0.95,
              },
            ],
          };
          const superseded = yield* evolution.captureFromConversation({
            threadId: botThreadId,
            runId: RunId.make("run:1"),
            userText: "以后不要用 npm install 了，统一改用 vp / pnpm",
            assistantText: "明白，后续统一用 vp / pnpm。",
          });
          assert.isTrue(superseded.ran);
          assert.strictEqual(superseded.supersededCount, 1);

          const afterSupersede = yield* memory.search({ query: "包管理 pnpm npm" });
          assert.strictEqual(afterSupersede.items.length, 1);
          assert.include(afterSupersede.items[0]!.summary, "vp / pnpm");

          // 3) Outcome feedback auto-pauses repeatedly contradicted bot_observed memory
          const badObservation = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "默认总是自动合并所有草稿 PR",
            trust: "bot_observed",
          });
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* store.recordRecall({
            logId: "log-1",
            threadId: botThreadId,
            memoryIds: [badObservation.item!.id],
            channel: "search",
            nowIso,
          });
          nextLlmReply = { operations: [] };
          for (let round = 0; round < 3; round += 1) {
            yield* evolution.captureFromConversation({
              threadId: botThreadId,
              userText: "不对，不要这样自动合并草稿 PR！",
              assistantText: "抱歉，我停止自动合并。",
            });
          }
          const reloadedBad = yield* memory.get(badObservation.item!.id);
          assert.strictEqual(reloadedBad?.status, "paused");

          // 4) Lane recovery extracts repo-scoped lesson
          nextLlmReply = {
            operations: [
              {
                op: "add",
                scopeKind: "repo",
                scopeKey: repoKey,
                kind: "lesson",
                summary: "修改 MCP 工具描述后必须验证 AgentContextBudget.test.ts 未超字节预算",
                confidence: 0.92,
              },
            ],
          };
          const recovery = yield* evolution.captureFromLaneRecovery({
            targetThreadId: codingThreadId,
            projectId,
            threadTitle: "Add bot memory tool",
            faultSummary: "CI failed on AgentContextBudget mcpToolListJsonBytes",
            resolutionSummary:
              "Annotated tool with botCallersOnly to keep coding thread budget at 0 bytes.",
          });
          assert.strictEqual(recovery.addedCount, 1);

          // 5) Pre-compaction flush captures unsaved Router Bot preferences
          nextLlmReply = {
            operations: [
              {
                op: "add",
                scopeKind: "global",
                kind: "preference",
                summary: "所有 PR 进入验收前必须完成 ponytail-review 且达到 0 P2+",
                confidence: 0.95,
              },
            ],
          };
          const flushed = yield* evolution.flushBeforeBotCompaction(botThreadId);
          assert.strictEqual(flushed.addedCount, 1);

          // 6) Dream consolidation promotes episode -> lesson and surfaces suggestedSkill
          const ep = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: repoKey,
            kind: "episode",
            summary: "多次在发版后检查 nightly.json 与 17 项发布产物完整性",
            trust: "bot_observed",
          });
          nextLlmReply = {
            merges: [],
            promotions: [
              {
                sourceId: String(ep.item!.id),
                newKind: "lesson",
                summary:
                  "Nightly 发版后需核对 nightly.json 与完整产物清单，且不自动重启本机 Desktop",
              },
            ],
            archiveIds: [],
            suggestedSkills: [
              {
                title: "Nightly release verification",
                summary: "Verify workflow artifacts and nightly.json feed after nightly release.",
                sourceMemoryIds: [String(ep.item!.id)],
              },
            ],
          };
          const dream = yield* evolution.runDream({ force: true });
          assert.isTrue(dream.ran);
          assert.strictEqual(dream.promotedCount, 1);
          assert.strictEqual(dream.suggestedSkills.length, 1);
          const promotedItem = yield* memory.get(ep.item!.id);
          assert.strictEqual(promotedItem?.kind, "lesson");
        }).pipe(Effect.provide(layer));
      }),
  );

  it("parses legacy markdown and redacts sensitive tokens deterministically", () => {
    const parsed = parseLegacyMemoryMarkdown(
      "# Bot Memory\n## Preferences\n- Always reply in Chinese\n## Active Initiatives\n- Track PR #702\n",
    );
    assert.strictEqual(parsed.length, 2);
    assert.strictEqual(parsed[0]!.kind, "preference");
    assert.strictEqual(parsed[1]!.kind, "episode");

    const cleaned = redactSensitiveMemoryText(
      "token=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
    );
    assert.notInclude(cleaned, "eyJhbGci");
  });

  it("quantizes 384-dim embeddings to Int8 accurately, handles sliced buffers, and rejects dimension mismatches", () => {
    for (let pair = 0; pair < 10; pair += 1) {
      const a = makeSeededVector(100 + pair * 31, 384);
      const b = makeSeededVector(200 + pair * 47, 384);
      const qa = quantizeEmbeddingInt8(a);
      const qb = quantizeEmbeddingInt8(b);
      const expected = float32Cosine(a, b);
      const actual = cosineInt8(qa, qb);
      assert.isBelow(Math.abs(actual - expected), 0.015);
    }

    const vecA = makeSeededVector(999, 384);
    const vecB = makeSeededVector(1234, 384);
    const qa = quantizeEmbeddingInt8(vecA);
    const qb = quantizeEmbeddingInt8(vecB);
    const padded = new Uint8Array(qa.bytes.byteLength + 32);
    padded.set(qa.bytes, 17);
    const slicedView = padded.subarray(17, 17 + qa.bytes.byteLength);
    assert.strictEqual(slicedView.byteOffset, 17);
    assert.strictEqual(cosineInt8({ ...qa, bytes: slicedView }, qb), cosineInt8(qa, qb));

    const shortQ = quantizeEmbeddingInt8(makeSeededVector(7, 128));
    assert.strictEqual(cosineInt8(qa, shortQ), 0);
    assert.strictEqual(
      cosineInt8(
        { bytes: new Uint8Array(0), dim: 0, scale: 1 },
        { bytes: new Uint8Array(0), dim: 0, scale: 1 },
      ),
      0,
    );
  });

  it.effect(
    "supports local_onnx hybrid RRF recall, strict scope isolation, e5 prefixes, and split-track z-score gating",
    () =>
      Effect.gen(function* () {
        const repoA = "github.com/acme/repo-a";
        const repoB = "github.com/acme/repo-b";
        const seenQueries: Array<string> = [];
        const seenPassages: Array<string> = [];

        // Share block 0 as an anisotropic e5 hub; keep dog on private block 1 and reserve block 23 for damping.
        const dogHub = 0.83;
        const dogVector = makeBlockUnitVector([
          [0, dogHub],
          [1, Math.sqrt(1 - dogHub * dogHub)],
        ]);
        const dogQueryVector = makeBlockUnitVector([
          [0, 0.94],
          [1, 0.23],
          [23, Math.sqrt(1 - 0.94 * 0.94 - 0.23 * 0.23)],
        ]);
        const flatAnisotropicQuery = makeBlockUnitVector([[0, 1]]);
        const bgSummaries: ReadonlyArray<{
          readonly scopeKind: "global" | "repo";
          readonly scopeKey?: string;
          readonly kind: "episode" | "lesson";
          readonly summary: string;
        }> = [
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #0：季度复盘会议纪要整理完成",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #1：CI 缓存命中率周报统计归档",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #2：监控告警阈值调优记录备份",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #3：研发环境网络代理切换备忘",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #4：依赖库安全漏洞扫描清单存档",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #5：灰度发布回滚演练时间表留档",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #6：Alpha 构建流水线并行度参数说明",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #7：Alpha 前端打包体积基线分析结论",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #8：Alpha 接口限流熔断策略配置备注",
          },
          {
            scopeKind: "repo",
            scopeKey: repoB,
            kind: "lesson",
            summary: "背景笔记 #9：Beta 私有结算任务对账窗口约束",
          },
        ];

        const bgVectors = Array.from({ length: bgSummaries.length }, (_, idx) => {
          const hub = 0.83;
          return makeBlockUnitVector([
            [0, hub],
            [idx + 2, Math.sqrt(1 - hub * hub)],
          ]);
        });

        const passageTextToVector = (rawText: string): Float32Array => {
          if (rawText.includes("豆包") || rawText.includes("秘密内部代号")) {
            return dogVector;
          }
          const match = /背景笔记 #(\d+)/.exec(rawText);
          const idx = match ? Number(match[1]) : 0;
          return bgVectors[idx % bgVectors.length]!;
        };

        const loader: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] = {
          embed: (input) =>
            Effect.sync(() => {
              assert.strictEqual(input.modelId, "Xenova/multilingual-e5-small");
              return input.texts.map((text) => {
                if (text.startsWith("query: ")) {
                  seenQueries.push(text);
                  const q = text.slice("query: ".length);
                  return q.includes("pet dog") ? dogQueryVector : flatAnisotropicQuery;
                }
                seenPassages.push(text);
                return passageTextToVector(text);
              });
            }),
        };

        const testLayer = makeTestLayers({
          settings: {
            botThreadMemoryHandoff: "auto",
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "local_onnx",
              localModelId: "Xenova/multilingual-e5-small",
            },
          },
          localOnnxLoader: loader,
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;

          const dogMemory = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "用户养了一只叫豆包的柴犬",
          });
          // Identical vector in repoB verifies scope isolation never leaks across repos.
          const repoBLeak = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: repoB,
            kind: "fact",
            summary: "秘密内部代号是豆包同向量条目",
          });
          for (const entry of bgSummaries) {
            yield* memory.mutate({
              action: "create",
              scopeKind: entry.scopeKind,
              ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : {}),
              kind: entry.kind,
              summary: entry.summary,
            });
          }

          const totalActive = 12;
          const reindexed = yield* memory.mutate({ action: "reindex", force: false });
          assert.strictEqual(reindexed.embeddingStatus?.state, "ready");
          assert.strictEqual(reindexed.embeddingStatus?.indexedCount, totalActive);
          assert.strictEqual(reindexed.embeddingStatus?.pendingCount, 0);
          assert.include(seenPassages, "passage: 用户养了一只叫豆包的柴犬");
          assert.isTrue(seenPassages.every((text) => text.startsWith("passage: ")));

          const listed = yield* memory.list({});
          assert.deepStrictEqual(listed.embeddingStatus, reindexed.embeddingStatus);

          seenQueries.length = 0;
          const routerHit = yield* memory.search({
            query: "what is the pet dog name",
            repositoryKey: repoA,
            gateMode: "router",
          });
          assert.deepStrictEqual(seenQueries, ["query: what is the pet dog name"]);
          assert.isTrue(routerHit.items.some((item) => item.id === dogMemory.item!.id));
          assert.isFalse(routerHit.items.some((item) => item.id === repoBLeak.item!.id));
          assert.isFalse(routerHit.items.some((item) => item.scopeKey === repoB));

          const flatAuto = yield* memory.packForHandoff({
            mode: "auto",
            query: "明天天气怎么样",
            repositoryKey: repoA,
          });
          assert.isFalse(flatAuto.disabled);
          assert.strictEqual(flatAuto.itemCount, 0);
          assert.strictEqual(flatAuto.block, "");

          const spikeAuto = yield* memory.packForHandoff({
            mode: "auto",
            query: "what is the pet dog name",
            repositoryKey: repoA,
          });
          assert.isFalse(spikeAuto.disabled);
          assert.isAtLeast(spikeAuto.itemCount, 1);
          assert.include(spikeAuto.memoryIds, dogMemory.item!.id);
          assert.notInclude(spikeAuto.memoryIds, repoBLeak.item!.id);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("invalidates embeddings on edit and re-indexes on model switch", () =>
    Effect.gen(function* () {
      const seenPassages: Array<{
        readonly modelId: string;
        readonly texts: ReadonlyArray<string>;
      }> = [];
      let failBackgroundEmbed = false;
      let embedAttempted = yield* Deferred.make<void>();

      const loader: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] = {
        embed: (input) =>
          Effect.gen(function* () {
            seenPassages.push({ modelId: input.modelId, texts: input.texts });
            if (failBackgroundEmbed) {
              yield* Deferred.succeed(embedAttempted, undefined);
              return yield* new BotMemoryError({ reason: "io_failed" });
            }
            return input.texts.map((_, idx) => makeSeededVector(idx + 1, 384));
          }),
      };

      const testLayer = makeTestLayers({
        settings: {
          botMemoryEmbedding: {
            ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
            mode: "local_onnx",
            localModelId: "Xenova/multilingual-e5-small",
          },
        },
        localOnnxLoader: loader,
      });

      yield* Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const store = yield* BotMemoryStore.BotMemoryStore;
        const serverSettings = yield* ServerSettings.ServerSettingsService;

        const m1 = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第一条测试记忆用于验证编辑失效",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第二条测试记忆用于计数校验",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第三条测试记忆用于模型切换回填",
        });

        const initial = yield* memory.mutate({ action: "reindex", force: false });
        assert.strictEqual(initial.embeddingStatus?.indexedCount, 3);
        assert.strictEqual(initial.embeddingStatus?.pendingCount, 0);

        failBackgroundEmbed = true;
        embedAttempted = yield* Deferred.make<void>();
        yield* memory.mutate({
          action: "update",
          id: m1.item!.id,
          summary: "第一条测试记忆的更新后摘要",
        });
        yield* Deferred.await(embedAttempted);
        assert.strictEqual(
          yield* store.countIndexedForModel("local_onnx:Xenova/multilingual-e5-small"),
          2,
        );

        failBackgroundEmbed = false;
        const backfilled = yield* memory.backfillEmbeddings({ allowInstall: false });
        assert.strictEqual(backfilled.state, "ready");
        assert.strictEqual(backfilled.indexedCount, 3);
        assert.strictEqual(backfilled.pendingCount, 0);

        yield* serverSettings.updateSettings({
          botMemoryEmbedding: {
            ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
            mode: "local_onnx",
            localModelId: "Xenova/bge-small-zh-v1.5",
          },
        });
        const afterSwitch = yield* memory.getEmbeddingStatus();
        assert.strictEqual(afterSwitch.modelId, "local_onnx:Xenova/bge-small-zh-v1.5");
        assert.strictEqual(afterSwitch.indexedCount, 0);
        assert.strictEqual(afterSwitch.pendingCount, 3);

        seenPassages.length = 0;
        const reindexedNew = yield* memory.mutate({ action: "reindex", force: false });
        assert.strictEqual(reindexedNew.embeddingStatus?.state, "ready");
        assert.strictEqual(reindexedNew.embeddingStatus?.indexedCount, 3);
        assert.strictEqual(reindexedNew.embeddingStatus?.pendingCount, 0);
        assert.isTrue(
          seenPassages
            .filter((call) => call.modelId === "Xenova/bge-small-zh-v1.5")
            .every((call) => call.texts.every((text) => !text.startsWith("passage: "))),
        );
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "supports openai_compatible backend with optional Ollama key, out-of-order indices, and graceful degradation",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly method: string;
          readonly url: string;
          readonly auth: string | undefined;
          readonly body: { readonly model?: string; readonly input?: ReadonlyArray<string> };
        }> = [];
        let responseMode: "ok" | "error_500" | "timeout" = "ok";

        const vecAlpha = makeBlockUnitVector([[0, 1]]);
        const vecBeta = makeBlockUnitVector([[1, 1]]);

        const httpClient: HttpClient.HttpClient = HttpClient.makeWith(
          (
            effect: Effect.Effect<
              HttpClientRequest.HttpClientRequest,
              HttpClientError.HttpClientError
            >,
          ) =>
            Effect.flatMap(effect, (request) => {
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "{}";
              const parsed = JSON.parse(rawBody) as {
                readonly model?: string;
                readonly input?: ReadonlyArray<string>;
              };
              requests.push({
                method: request.method,
                url: request.url,
                auth: request.headers.authorization,
                body: parsed,
              });

              if (responseMode === "error_500") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("upstream failure", { status: 500 }),
                  ),
                );
              }
              if (responseMode === "timeout") {
                return Effect.sleep("20 seconds").pipe(
                  Effect.map(() =>
                    HttpClientResponse.fromWeb(request, Response.json({ data: [] })),
                  ),
                );
              }

              const inputs = parsed.input ?? [];
              const data = inputs
                .map((text, index) => ({
                  index,
                  embedding: Array.from(
                    text.includes("alpha") || text.includes("first topic") ? vecAlpha : vecBeta,
                  ),
                }))
                .toReversed();
              return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data })));
            }),
          Effect.succeed,
        );

        const testLayer = makeTestLayers({
          settings: {
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "openai_compatible",
              apiBaseUrl: "http://127.0.0.1:11434/v1/",
              apiModel: "nomic-embed-text",
              apiKey: "",
            },
          },
          httpClient,
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const embedService = yield* BotMemoryEmbeddingService.BotMemoryEmbeddingService;
          const serverSettings = yield* ServerSettings.ServerSettingsService;

          const alphaItem = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "alpha service uses strict retries",
          });
          const betaItem = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "beta worker batches events",
          });

          requests.length = 0;
          const reindexed = yield* memory.mutate({ action: "reindex", force: true });
          assert.strictEqual(reindexed.embeddingStatus?.state, "ready");
          assert.strictEqual(reindexed.embeddingStatus?.indexedCount, 2);
          assert.isAtLeast(requests.length, 1);
          const indexReq = requests[0]!;
          assert.strictEqual(indexReq.method, "POST");
          assert.strictEqual(indexReq.url, "http://127.0.0.1:11434/v1/embeddings");
          assert.isUndefined(indexReq.auth);
          assert.strictEqual(indexReq.body.model, "nomic-embed-text");
          assert.strictEqual(indexReq.body.input?.length, 2);

          // Out-of-order response indices must map back to the right memories (zero lexical overlap).
          const alphaHit = yield* memory.search({
            query: "first topic",
            gateMode: "router",
          });
          assert.strictEqual(alphaHit.items[0]?.id, alphaItem.item!.id);
          assert.isFalse(alphaHit.items.some((item) => item.id === betaItem.item!.id));

          const betaHit = yield* memory.search({
            query: "second topic",
            gateMode: "router",
          });
          assert.strictEqual(betaHit.items[0]?.id, betaItem.item!.id);
          assert.isFalse(betaHit.items.some((item) => item.id === alphaItem.item!.id));

          // Non-empty API key sends Authorization: Bearer header.
          yield* serverSettings.updateSettings({
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "openai_compatible",
              apiBaseUrl: "http://127.0.0.1:11434/v1",
              apiModel: "nomic-embed-text",
              apiKey: "sk-ollama-secret",
            },
          });
          requests.length = 0;
          const authQuery = yield* embedService.embedQuery("alpha");
          assert.isNotNull(authQuery);
          assert.strictEqual(requests[0]?.auth, "Bearer sk-ollama-secret");

          // HTTP 500 degrades gracefully to sparse fallback.
          responseMode = "error_500";
          const failed500 = yield* embedService.embedQuery("alpha");
          assert.isNull(failed500);
          assert.strictEqual((yield* embedService.getRuntimeSnapshot()).state, "error");
          const sparseFallback500 = yield* memory.search({ query: "alpha retries" });
          assert.isTrue(sparseFallback500.items.some((item) => item.id === alphaItem.item!.id));

          // Request timeout degrades gracefully via TestClock without blocking sparse search.
          responseMode = "timeout";
          const timedOutFiber = yield* embedService.embedQuery("alpha").pipe(Effect.forkChild);
          yield* TestClock.adjust("16 seconds");
          const failedTimeout = yield* Fiber.join(timedOutFiber);
          assert.isNull(failedTimeout);
          const timeoutSnap = yield* embedService.getRuntimeSnapshot();
          assert.strictEqual(timeoutSnap.state, "error");
          assert.include(timeoutSnap.lastError ?? "", "timed out");

          const fallbackSearchFiber = yield* memory
            .search({ query: "alpha retries" })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("16 seconds");
          const sparseFallbackTimeout = yield* Fiber.join(fallbackSearchFiber);
          assert.isTrue(sparseFallbackTimeout.items.some((item) => item.id === alphaItem.item!.id));
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("reconciles replaceFromMarkdown edits losslessly back to SQLite across scopes", () =>
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;

      const kept = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "preference",
        summary: "Prefer concise bullet summaries",
        pinned: true,
      });
      const removed = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "fact",
        summary: "Temporary note to delete in markdown",
      });
      const repoItem = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey: "git:github.com/org/t3code",
        kind: "lesson",
        summary: "Run vp run check:changed before push",
      });

      const exported = yield* memory.exportMarkdown();
      assert.include(exported, "Prefer concise bullet summaries");
      assert.include(exported, "Temporary note to delete in markdown");
      assert.include(exported, "(git:github.com/org/t3code) Run vp run check:changed");

      const edited = [
        "# Bot Memory",
        "",
        "## Global",
        "",
        "- [pinned] [preference] Prefer concise bullet summaries",
        "  Updated detail line from markdown",
        "- [fact] Added directly in MEMORY.md editor",
        "",
        "## Repositories",
        "",
        "- [lesson] (git:github.com/org/t3code) Run vp run check:changed before push",
      ].join("\n");

      const afterMarkdown = yield* memory.replaceFromMarkdown(edited);
      assert.include(afterMarkdown, "Updated detail line from markdown");
      assert.include(afterMarkdown, "Added directly in MEMORY.md editor");
      assert.notInclude(afterMarkdown, "Temporary note to delete in markdown");

      // Untouched items keep their original IDs while deleted lines become tombstones.
      const keptAfter = yield* memory.get(kept.item!.id);
      assert.strictEqual(keptAfter?.detail, "Updated detail line from markdown");
      assert.strictEqual(keptAfter?.pinned, true);
      const repoAfter = yield* memory.get(repoItem.item!.id);
      assert.strictEqual(repoAfter?.status, "active");
      const removedAfter = yield* memory.get(removed.item!.id);
      assert.strictEqual(removedAfter?.status, "deleted");

      const activeList = yield* memory.list({ status: "active" });
      assert.strictEqual(activeList.totalActive, 3);
      assert.isTrue(
        activeList.items.some((item) => item.summary === "Added directly in MEMORY.md editor"),
      );

      // Multiline detail starting with `- ` and `## `, 1-char summary, and `)` in scopeKey round-trip losslessly.
      const edge = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey: "folder:/Users/dev/app (v2)",
        kind: "fact",
        summary: "茶",
        detail: "- bullet detail\n## heading detail",
      });
      const edgeExported = yield* memory.exportMarkdown();
      const afterEdgeRoundTrip = yield* memory.replaceFromMarkdown(edgeExported);
      const edgeAfter = yield* memory.get(edge.item!.id);
      assert.strictEqual(edgeAfter?.status, "active");
      assert.strictEqual(edgeAfter?.summary, "茶");
      assert.strictEqual(edgeAfter?.scopeKey, "folder:/Users/dev/app (v2)");
      assert.strictEqual(edgeAfter?.detail, "- bullet detail\n## heading detail");
      assert.include(afterEdgeRoundTrip, "  > - bullet detail");
      assert.include(afterEdgeRoundTrip, "  > ## heading detail");

      // Missing `(scopeKey)` under `## Repositories` must be rejected rather than silently widened to global.
      const invalidErr = yield* memory
        .replaceFromMarkdown("# Bot Memory\n\n## Repositories\n\n- [lesson] missing scope key")
        .pipe(Effect.flip);
      assert.strictEqual(invalidErr.reason, "invalid");

      // Non-canonical headings containing legacy substrings (e.g. `## Local Environment Preferences`)
      // must be rejected in strict mode rather than widening local notes to global.
      const unknownHeadingErr = yield* memory
        .replaceFromMarkdown(
          "# Bot Memory\n\n## Local Environment Preferences\n\n- [preference] Stay on this host",
        )
        .pipe(Effect.flip);
      assert.strictEqual(unknownHeadingErr.reason, "invalid");
    }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "enforces opt-in bilateral cross-machine sync with HLC LWW, tombstones, and secret redaction",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const serverSettings = yield* ServerSettings.ServerSettingsService;

        // Disabled by default: both export and inbound apply fail with disabled.
        const exportDisabled = yield* memory.exportSyncSnapshot().pipe(Effect.flip);
        assert.strictEqual(exportDisabled.reason, "disabled");
        const applyDisabled = yield* memory.applyRemoteSync({ records: [] }).pipe(Effect.flip);
        assert.strictEqual(applyDisabled.reason, "disabled");

        // Seed local items before turning sync on.
        const portable = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "Always write PR descriptions in Chinese",
        });
        const localEnvOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "env",
          kind: "fact",
          summary: "Local proxy listens on port 7890",
        });
        const folderOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: "folder:/Users/dev/scratch",
          kind: "lesson",
          summary: "Folder-scoped note stays local",
        });
        const episodeOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "episode",
          summary: "Working on branch xyz today",
        });

        yield* serverSettings.updateSettings({ botMemorySyncEnabled: true });
        const promoted = yield* memory.promotePortableMemoriesForSync();
        assert.strictEqual(promoted, 1);

        const snapshot = yield* memory.exportSyncSnapshot();
        const ids = snapshot.records.map((r) => r.id);
        assert.include(ids, portable.item!.id);
        assert.notInclude(ids, localEnvOnly.item!.id);
        assert.notInclude(ids, folderOnly.item!.id);
        assert.notInclude(ids, episodeOnly.item!.id);

        const peerEnvId = EnvironmentId.make("env-peer-remote");
        const nowIso = IsoDateTime.make("2026-12-27T12:00:00.000Z");
        const newerMs = snapshot.records[0]!.hlcPhysicalMs + 60_000;
        const remoteNewId = BotMemoryId.make("mem-remote-new-1");
        const remoteEnvLeakId = BotMemoryId.make("mem-remote-env-leak");

        const applied = yield* memory.applyRemoteSync(
          {
            records: [
              // Newer LWW update for existing portable record + secret redaction check.
              {
                ...snapshot.records[0]!,
                summary: "Updated remote rule with token ghp_123456789012345678901234567890123456",
                hlcPhysicalMs: newerMs,
                hlcLogical: 1,
                hlcEnvironmentId: peerEnvId,
                updatedAt: nowIso,
              },
              // Brand new portable record from peer.
              {
                id: remoteNewId,
                scopeKind: "repo",
                scopeKey: "git:github.com/org/t3code",
                kind: "lesson",
                summary: "Synced repo pitfall from peer Mac",
                detail: "",
                pinned: false,
                status: "active",
                supersededBy: null,
                trust: "user_explicit",
                confidence: 0.9,
                sourceEnvironmentId: peerEnvId,
                propagationPolicy: "trusted-all",
                hlcPhysicalMs: newerMs,
                hlcLogical: 0,
                hlcEnvironmentId: peerEnvId,
                createdAt: nowIso,
                updatedAt: nowIso,
                deletedAt: null,
              },
              // Non-portable env record must be ignored even if peer sent it.
              {
                id: remoteEnvLeakId,
                scopeKind: "env",
                scopeKey: String(peerEnvId),
                kind: "fact",
                summary: "Remote local-only secret path",
                detail: "",
                pinned: false,
                status: "active",
                supersededBy: null,
                trust: "user_explicit",
                confidence: 0.9,
                sourceEnvironmentId: peerEnvId,
                propagationPolicy: "trusted-all",
                hlcPhysicalMs: newerMs,
                hlcLogical: 0,
                hlcEnvironmentId: peerEnvId,
                createdAt: nowIso,
                updatedAt: nowIso,
                deletedAt: null,
              },
            ],
          },
          peerEnvId,
        );
        assert.strictEqual(applied.appliedCount, 2);

        const updatedPortable = yield* memory.get(portable.item!.id);
        assert.include(updatedPortable?.summary ?? "", "[REDACTED_GH_TOKEN]");
        assert.notInclude(updatedPortable?.summary ?? "", "ghp_1234567890");
        const syncedRepo = yield* memory.get(remoteNewId);
        assert.strictEqual(syncedRepo?.summary, "Synced repo pitfall from peer Mac");
        assert.isNull(yield* memory.get(remoteEnvLeakId));

        // Older HLC record must be ignored (no rollback).
        const staleApply = yield* memory.applyRemoteSync({
          records: [
            {
              ...snapshot.records[0]!,
              summary: "Stale older overwrite attempt",
              hlcPhysicalMs: 0,
              hlcLogical: 0,
              hlcEnvironmentId: peerEnvId,
              updatedAt: nowIso,
            },
          ],
        });
        assert.strictEqual(staleApply.appliedCount, 0);
        assert.notInclude((yield* memory.get(portable.item!.id))?.summary ?? "", "Stale older");

        // Tombstone with newer HLC propagates deletion cleanly.
        const tombstoneApply = yield* memory.applyRemoteSync({
          records: [
            {
              id: remoteNewId,
              scopeKind: "repo",
              scopeKey: "git:github.com/org/t3code",
              kind: "lesson",
              summary: "Synced repo pitfall from peer Mac",
              detail: "",
              pinned: false,
              status: "deleted",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: newerMs + 5_000,
              hlcLogical: 0,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: nowIso,
            },
          ],
        });
        assert.strictEqual(tombstoneApply.appliedCount, 1);
        assert.strictEqual((yield* memory.get(remoteNewId))?.status, "deleted");

        // Clock-skew protection: deleting a record whose HLC is 5 minutes in the future must still
        // advance monotonically so the remote peer's older active record cannot resurrect it.
        const futureMs = newerMs + 300_000;
        const skewedId = BotMemoryId.make("mem-skewed-future-1");
        yield* memory.applyRemoteSync({
          records: [
            {
              id: skewedId,
              scopeKind: "global",
              scopeKey: "global",
              kind: "fact",
              summary: "Created by a clock-skewed peer ahead of local wall clock",
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: futureMs,
              hlcLogical: 2,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
        });
        yield* memory.mutate({ action: "delete", id: skewedId });
        const resurrAttempt = yield* memory.applyRemoteSync({
          records: [
            {
              id: skewedId,
              scopeKind: "global",
              scopeKey: "global",
              kind: "fact",
              summary: "Created by a clock-skewed peer ahead of local wall clock",
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: futureMs,
              hlcLogical: 2,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
        });
        assert.strictEqual(resurrAttempt.appliedCount, 0);
        assert.strictEqual((yield* memory.get(skewedId))?.status, "deleted");

        // Moving a shared memory into a private `env` scope emits a redacted shared tombstone
        // and keeps private content separate without disclosing it over sync.
        const movedPrivate = yield* memory.mutate({
          action: "update",
          id: portable.item!.id,
          scopeKind: "env",
          scopeKey: "local",
        });
        assert.isNotNull(movedPrivate.item);
        assert.notStrictEqual(movedPrivate.item!.id, portable.item!.id);
        assert.strictEqual(movedPrivate.item!.scopeKind, "env");
        assert.strictEqual(movedPrivate.item!.propagationPolicy, "local-only");
        const withdrawnRow = yield* memory.get(portable.item!.id);
        assert.strictEqual(withdrawnRow?.status, "deleted");
        assert.strictEqual(withdrawnRow?.summary, "[deleted]");
        assert.strictEqual(withdrawnRow?.detail, "");
        const afterWithdrawSnapshot = yield* memory.exportSyncSnapshot();
        const exportedTombstone = afterWithdrawSnapshot.records.find(
          (rec) => rec.id === portable.item!.id,
        );
        assert.isDefined(exportedTombstone);
        assert.strictEqual(exportedTombstone?.status, "deleted");
        assert.strictEqual(exportedTombstone?.summary, "[deleted]");
        assert.strictEqual(exportedTombstone?.detail, "");

        // Explicit local-only global memories must never be auto-promoted when toggling sync on.
        const explicitPrivate = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Explicitly local-only global note",
          propagationPolicy: "local-only",
        });
        yield* serverSettings.updateSettings({ botMemorySyncEnabled: false });
        const defaultLocal = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Default local global note while sync off",
        });
        yield* serverSettings.updateSettings({ botMemorySyncEnabled: true });
        const promotedCount = yield* memory.promotePortableMemoriesForSync();
        assert.isAtLeast(promotedCount, 1);
        assert.strictEqual(
          (yield* memory.get(explicitPrivate.item!.id))?.propagationPolicy,
          "local-only",
        );
        assert.strictEqual(
          (yield* memory.get(defaultLocal.item!.id))?.propagationPolicy,
          "trusted-all",
        );

        // Pin budget reconciliation defers across active peer pulls so concurrent merges do not
        // prematurely unpin rows before later pages arrive, then reconciles once on completion.
        const remotePinRecords = Array.from({ length: 6 }, (_, index) => ({
          id: BotMemoryId.make(`mem-remote-pin-${index}`),
          scopeKind: "global" as const,
          scopeKey: "global",
          kind: "preference" as const,
          summary: `Remote pinned rule #${index}`,
          detail: "",
          pinned: true,
          status: "active" as const,
          supersededBy: null,
          trust: "user_explicit" as const,
          confidence: 0.95,
          sourceEnvironmentId: peerEnvId,
          propagationPolicy: "trusted-all" as const,
          hlcPhysicalMs: futureMs + 10_000 + index * 100,
          hlcLogical: 0,
          hlcEnvironmentId: peerEnvId,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        }));
        yield* memory.withSyncPull(
          Effect.gen(function* () {
            // Peer begins a multi-batch inbound push (`moreBatches: true`).
            yield* memory.applyRemoteSync(
              { records: remotePinRecords.slice(0, 4), moreBatches: true },
              peerEnvId,
            );
            // Pull snapshot and empty discovery from the same peer must NOT clear its active inbound marker.
            yield* memory.applyRemoteSync({ records: remotePinRecords.slice(4, 6) }, peerEnvId, {
              reconcilePins: false,
              isPullSnapshot: true,
            });
            yield* memory.applyRemoteSync({ records: [] }, peerEnvId);
            const midPullPins = yield* memory.list({ limit: 50 });
            assert.strictEqual(midPullPins.pinnedCount, 6);
          }),
        );
        // Pull exited, but peer's inbound push is still unfinished, so pins stay deferred.
        assert.strictEqual((yield* memory.list({ limit: 50 })).pinnedCount, 6);
        // Final inbound push batch completes peer's push and reconciles the pin budget once.
        yield* memory.applyRemoteSync({ records: [], moreBatches: false }, peerEnvId);
        const listAfterPins = yield* memory.list({ limit: 50 });
        assert.isAtMost(listAfterPins.pinnedCount, 5);
        assert.strictEqual(
          (yield* memory.get(BotMemoryId.make("mem-remote-pin-0")))?.pinned,
          false,
        );
        assert.strictEqual((yield* memory.get(BotMemoryId.make("mem-remote-pin-5")))?.pinned, true);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect("rewards handoff memories idempotently on green supervised thread completion", () =>
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;
      const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

      const created = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "lesson",
        summary: "Always run vp run check:changed before pushing",
      });
      const threadId = ThreadId.make("thread-handoff-green-1");
      const packed = yield* memory.packForHandoff({
        ids: [created.item!.id],
        mode: "router_selected",
        targetThreadId: threadId,
      });
      assert.strictEqual(packed.itemCount, 1);

      const firstReward = yield* evolution.recordHandoffOutcome({ targetThreadId: threadId });
      assert.strictEqual(firstReward, 1);
      const afterFirst = yield* memory.get(created.item!.id);
      assert.strictEqual(afterFirst?.helpfulCount, 1);

      // Repeated green runs on the same thread must not double-count the same handoff.
      const secondReward = yield* evolution.recordHandoffOutcome({ targetThreadId: threadId });
      assert.strictEqual(secondReward, 0);
      const afterSecond = yield* memory.get(created.item!.id);
      assert.strictEqual(afterSecond?.helpfulCount, 1);

      // Optimistic concurrency: stale expectedUpdatedAt must fail with conflict without clobbering.
      const staleUpdatedAt = created.item!.updatedAt;
      yield* TestClock.adjust("2 seconds");
      const freshUpdate = yield* memory.mutate({
        action: "update",
        id: created.item!.id,
        summary: "Updated check:changed rule",
      });
      assert.strictEqual(freshUpdate.item?.summary, "Updated check:changed rule");
      const conflictErr = yield* memory
        .mutate({
          action: "update",
          id: created.item!.id,
          summary: "Stale clobber attempt",
          expectedUpdatedAt: staleUpdatedAt,
        })
        .pipe(Effect.flip);
      assert.strictEqual(conflictErr.reason, "conflict");
      assert.strictEqual(
        (yield* memory.get(created.item!.id))?.summary,
        "Updated check:changed rule",
      );
    }).pipe(Effect.provide(makeTestLayers())),
  );
});
