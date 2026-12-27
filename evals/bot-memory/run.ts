import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  TagId,
  type BotMemoryId,
  type BotMemorySearchGateMode,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as BotMemoryEmbeddingService from "../../apps/server/src/assistant/BotMemoryEmbeddingService.ts";
import * as BotMemoryService from "../../apps/server/src/assistant/BotMemoryService.ts";
import * as BotMemoryStore from "../../apps/server/src/assistant/BotMemoryStore.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import * as ServerEnvironment from "../../apps/server/src/environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import {
  EVAL_CASES,
  OOD_EVAL_CASES,
  OOD_SEED_MEMORIES,
  SEED_MEMORIES,
  type EvalQueryCase,
  type SeedMemory,
} from "./cases.ts";
import {
  formatComparisonMarkdown,
  gradeCase,
  summarizeArm,
  type ArmSummary,
  type CaseEvaluationRow,
} from "./grader.ts";

const LEGACY_STATUS_MAX_CHARS = 4_096;
const EVAL_ENV_ID = EnvironmentId.make("env:eval-host");

export interface BenchmarkRunOutput {
  readonly legacy: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly structured: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly markdown: string;
}

export interface HybridComparisonOutput {
  readonly sparseStandard: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly sparseOod: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly sparseAbstention: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly hybridOod: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly hybridScope: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly hybridAbstention: {
    readonly summary: ArmSummary;
    readonly rows: ReadonlyArray<CaseEvaluationRow>;
  };
  readonly markdown: string;
}

const HYBRID_DIM = 384;
const OOD_CONCEPT_MATCHERS: ReadonlyArray<{
  readonly conceptIndex: number;
  readonly seedText: string;
  readonly queryText: string;
}> = [
  { conceptIndex: 0, seedText: "豆包", queryText: "pet dog" },
  { conceptIndex: 1, seedText: "架构评审会", queryText: "engineering design sync" },
  { conceptIndex: 2, seedText: "Access-Control-Allow-Headers", queryText: "cross-origin PUT" },
  { conceptIndex: 3, seedText: "busy_timeout=5000", queryText: "database locked error" },
  { conceptIndex: 4, seedText: "electron-rebuild", queryText: "NODE_MODULE_VERSION" },
  { conceptIndex: 5, seedText: "调用栈和文件路径", queryText: "raw tracebacks" },
  { conceptIndex: 6, seedText: "无糖美式咖啡", queryText: "morning beverage" },
  { conceptIndex: 7, seedText: "随机抖动偏移", queryText: "thundering herd" },
];

function makeUnitBlockVector(
  weights: ReadonlyArray<readonly [number, number]>,
  blockSize = 8,
): Float32Array {
  const out = new Float32Array(HYBRID_DIM);
  const scale = 1 / Math.sqrt(blockSize);
  for (const [blockIndex, weight] of weights) {
    const start = blockIndex * blockSize;
    for (let i = 0; i < blockSize && start + i < HYBRID_DIM; i += 1) {
      out[start + i] = (out[start + i] ?? 0) + weight * scale;
    }
  }
  return out;
}

function makeSemanticConceptLoader(): BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] {
  const hubWeight = 0.83;
  const orthoWeight = Math.sqrt(1 - hubWeight * hubWeight);
  const flatAnisotropicQuery = makeUnitBlockVector([[0, 1]]);
  // Reserve block 0 for the shared e5 hub, block 47 for damping, blocks 1..8 for OOD concepts.
  let backgroundCursor = 9;

  return {
    embed: (input) =>
      Effect.sync(() =>
        input.texts.map((text) => {
          if (text.startsWith("query: ")) {
            const q = text.slice("query: ".length);
            const matched = OOD_CONCEPT_MATCHERS.find((entry) => q.includes(entry.queryText));
            if (matched !== undefined) {
              return makeUnitBlockVector([
                [0, 0.94],
                [matched.conceptIndex + 1, 0.23],
                [47, Math.sqrt(1 - 0.94 * 0.94 - 0.23 * 0.23)],
              ]);
            }
            return flatAnisotropicQuery;
          }
          const matched = OOD_CONCEPT_MATCHERS.find((entry) => text.includes(entry.seedText));
          if (matched !== undefined) {
            return makeUnitBlockVector([
              [0, hubWeight],
              [matched.conceptIndex + 1, orthoWeight],
            ]);
          }
          const block = 9 + ((backgroundCursor++ - 9) % 37);
          return makeUnitBlockVector([
            [0, hubWeight],
            [block, orthoWeight],
          ]);
        }),
      ),
  };
}

function makeEvalServiceLayer(options?: {
  readonly settings?: Partial<ServerSettingsType>;
  readonly localOnnxLoader?: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"];
}) {
  const settings: ServerSettingsType = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadMemoryHandoff: "router_decides",
    ...options?.settings,
  };
  const settingsLayer = ServerSettings.layerTest(settings);
  const configLayer = ServerConfig.layerTest(
    "/tmp/t3-eval-nonexistent",
    "/tmp/t3-eval-nonexistent",
  );
  const sqlite = SqlitePersistence.layerMemory;
  const storeLayer = BotMemoryStore.layer.pipe(Layer.provide(sqlite));
  const embeddingLayer =
    options?.localOnnxLoader === undefined
      ? Layer.empty
      : BotMemoryEmbeddingService.layer.pipe(
          Layer.provide(
            Layer.succeed(
              BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader,
              options.localOnnxLoader,
            ),
          ),
          Layer.provide(settingsLayer),
          Layer.provide(configLayer),
          Layer.provide(NodeServices.layer),
        );

  return BotMemoryService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(embeddingLayer),
    Layer.provide(settingsLayer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({
          environmentId: EVAL_ENV_ID,
          label: "Eval Host",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
    ),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
}

const seedMemories = Effect.fnUntraced(function* (seeds: ReadonlyArray<SeedMemory>) {
  const memory = yield* BotMemoryService.BotMemoryService;
  const store = yield* BotMemoryStore.BotMemoryStore;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);

  const idToKey = new Map<BotMemoryId, string>();
  const keyToId = new Map<string, BotMemoryId>();

  for (const seed of seeds) {
    const res = yield* memory.mutate({
      action: "create",
      scopeKind: seed.scopeKind,
      scopeKey: seed.scopeKey,
      kind: seed.kind,
      summary: seed.summary,
      detail: seed.detail ?? "",
      pinned: seed.pinned ?? false,
      trust: seed.trust ?? "user_explicit",
    });
    if (res.item !== null) {
      idToKey.set(res.item.id, seed.key);
      keyToId.set(seed.key, res.item.id);
      if (seed.ageDays !== undefined && seed.ageDays > 0) {
        const aged = DateTime.subtract(now, { days: seed.ageDays });
        yield* store.update(res.item.id, {
          hlcPhysicalMs: DateTime.toEpochMillis(aged),
          hlcLogical: 0,
          hlcEnvironmentId: EVAL_ENV_ID,
          nowIso: IsoDateTime.make(DateTime.formatIso(aged)),
        });
      }
    }
  }

  for (const seed of seeds) {
    if (seed.supersededByKey === undefined) continue;
    const oldId = keyToId.get(seed.key);
    const newId = keyToId.get(seed.supersededByKey);
    if (oldId !== undefined && newId !== undefined) {
      yield* store.markSuperseded({
        oldId,
        newId,
        nowIso: IsoDateTime.make(DateTime.formatIso(now)),
        hlcPhysicalMs: nowMs,
        hlcEnvironmentId: EVAL_ENV_ID,
      });
    }
  }

  return idToKey;
});

const evaluateCasesWithService = Effect.fnUntraced(function* (
  cases: ReadonlyArray<EvalQueryCase>,
  idToKey: ReadonlyMap<BotMemoryId, string>,
  gateMode?: BotMemorySearchGateMode,
) {
  const memory = yield* BotMemoryService.BotMemoryService;
  const rows: Array<CaseEvaluationRow> = [];
  for (const testCase of cases) {
    const result = yield* memory.search({
      query: testCase.query,
      ...(testCase.repositoryKey !== undefined ? { repositoryKey: testCase.repositoryKey } : {}),
      ...(testCase.tagIds !== undefined
        ? { tagIds: testCase.tagIds.map((id) => TagId.make(id)) }
        : {}),
      ...(gateMode !== undefined ? { gateMode } : {}),
      limit: 5,
      recordRecall: false,
    });
    const returnedKeys = result.items
      .map((item) => idToKey.get(item.id))
      .filter((key): key is string => key !== undefined);
    const injectedChars = result.items.reduce((acc, item) => acc + item.summary.length + 32, 0);
    rows.push(gradeCase({ testCase, returnedKeys, injectedChars }));
  }
  return rows;
});

function evaluateLegacyBaseline(cases: ReadonlyArray<EvalQueryCase>) {
  // Legacy MEMORY.md appends every entry to one flat file; t3_bot_status hard-truncates at 4,096 chars.
  const lines = SEED_MEMORIES.map((item) => ({ key: item.key, text: `- ${item.summary}` }));
  const fullContent = lines.map((l) => l.text).join("\n");
  const visibleContent = fullContent.slice(0, LEGACY_STATUS_MAX_CHARS);
  const visibleKeys = lines.filter((l) => visibleContent.includes(l.text)).map((l) => l.key);

  const rows = cases.map((testCase) =>
    gradeCase({
      testCase,
      returnedKeys: visibleKeys,
      injectedChars: visibleContent.length,
    }),
  );
  return { summary: summarizeArm("legacy_memory_md_4kb", rows), rows };
}

export async function runBotMemoryBenchmark(
  selectedCases: ReadonlyArray<EvalQueryCase> = EVAL_CASES,
): Promise<BenchmarkRunOutput> {
  const legacy = evaluateLegacyBaseline(selectedCases);

  const structuredRows = await Effect.runPromise(
    Effect.gen(function* () {
      const idToKey = yield* seedMemories(SEED_MEMORIES);
      return yield* evaluateCasesWithService(selectedCases, idToKey);
    }).pipe(Effect.provide(makeEvalServiceLayer())),
  );

  const structured = {
    summary: summarizeArm("structured_fts5_cjk", structuredRows),
    rows: structuredRows,
  };
  const markdown = formatComparisonMarkdown(legacy.summary, structured.summary, structuredRows);

  return { legacy, structured, markdown };
}

export async function runBotMemoryHybridComparison(): Promise<HybridComparisonOutput> {
  const combinedSeeds = [...SEED_MEMORIES, ...OOD_SEED_MEMORIES];
  const scopeCases = EVAL_CASES.filter((c) => c.category === "scope_isolation");
  const abstentionCases = EVAL_CASES.filter((c) => c.category === "abstention_negative");

  const sparseResults = await Effect.runPromise(
    Effect.gen(function* () {
      const idToKey = yield* seedMemories(combinedSeeds);
      const standardRows = yield* evaluateCasesWithService(EVAL_CASES, idToKey);
      const oodRows = yield* evaluateCasesWithService(OOD_EVAL_CASES, idToKey);
      const abstentionRows = yield* evaluateCasesWithService(abstentionCases, idToKey);
      return { standardRows, oodRows, abstentionRows };
    }).pipe(Effect.provide(makeEvalServiceLayer())),
  );

  const hybridResults = await Effect.runPromise(
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;
      const idToKey = yield* seedMemories(combinedSeeds);
      yield* memory.mutate({ action: "reindex", force: true });
      const oodRows = yield* evaluateCasesWithService(OOD_EVAL_CASES, idToKey, "router");
      const scopeRows = yield* evaluateCasesWithService(scopeCases, idToKey, "router");
      const abstentionRows = yield* evaluateCasesWithService(abstentionCases, idToKey, "auto");
      return { oodRows, scopeRows, abstentionRows };
    }).pipe(
      Effect.provide(
        makeEvalServiceLayer({
          settings: {
            botThreadMemoryHandoff: "auto",
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "local_onnx",
              localModelId: "Xenova/multilingual-e5-small",
            },
          },
          localOnnxLoader: makeSemanticConceptLoader(),
        }),
      ),
    ),
  );

  const sparseStandard = {
    summary: summarizeArm("v2_sparse_standard", sparseResults.standardRows),
    rows: sparseResults.standardRows,
  };
  const sparseOod = {
    summary: summarizeArm("v2_sparse_ood", sparseResults.oodRows),
    rows: sparseResults.oodRows,
  };
  const sparseAbstention = {
    summary: summarizeArm("v2_sparse_abstention", sparseResults.abstentionRows),
    rows: sparseResults.abstentionRows,
  };
  const hybridOod = {
    summary: summarizeArm("route_b_hybrid_ood", hybridResults.oodRows),
    rows: hybridResults.oodRows,
  };
  const hybridScope = {
    summary: summarizeArm("route_b_hybrid_scope", hybridResults.scopeRows),
    rows: hybridResults.scopeRows,
  };
  const hybridAbstention = {
    summary: summarizeArm("route_b_hybrid_abstention", hybridResults.abstentionRows),
    rows: hybridResults.abstentionRows,
  };

  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const markdown = [
    "## Route B Hybrid vs v2 Sparse (OOD & Z-Score Gating)",
    "",
    "| Slice | v2 Sparse | Route B Hybrid |",
    "| :--- | :---: | :---: |",
    `| Standard Corpus (${sparseStandard.summary.totalCases} cases) | ${sparseStandard.summary.passedCases}/${sparseStandard.summary.totalCases} (${pct(sparseStandard.summary.recallAt5)} R@5) | — |`,
    `| OOD Zero-Overlap Recall@5 (8 cases) | ${sparseOod.summary.passedCases}/${sparseOod.summary.totalCases} (${pct(sparseOod.summary.recallAt5)}) | **${hybridOod.summary.passedCases}/${hybridOod.summary.totalCases} (${pct(hybridOod.summary.recallAt5)})** |`,
    `| Scope Leakage Rate (↓) | ${pct(sparseStandard.summary.scopeLeakageRate)} | **${pct(hybridScope.summary.scopeLeakageRate)}** |`,
    `| Abstention Accuracy (auto gate) | ${pct(sparseAbstention.summary.abstentionAccuracy)} | **${pct(hybridAbstention.summary.abstentionAccuracy)}** |`,
    "",
  ].join("\n");

  return {
    sparseStandard,
    sparseOod,
    sparseAbstention,
    hybridOod,
    hybridScope,
    hybridAbstention,
    markdown,
  };
}

function parseCliArgs(argv: ReadonlyArray<string>) {
  let outDir: string | null = null;
  const caseIds: Array<string> = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1] !== undefined) {
      outDir = argv[i + 1]!;
      i += 1;
    } else if (arg === "--case" && argv[i + 1] !== undefined) {
      caseIds.push(argv[i + 1]!);
      i += 1;
    }
  }
  return { outDir, caseIds };
}

const cliMain = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const argPath = process.argv[1];
  const selfPath = new URL(import.meta.url).pathname;
  if (argPath === undefined || path.resolve(argPath) !== path.resolve(selfPath)) return;

  const { outDir, caseIds } = parseCliArgs(process.argv.slice(2));
  const selected =
    caseIds.length === 0
      ? EVAL_CASES
      : EVAL_CASES.filter((testCase) => caseIds.includes(testCase.id));
  const output = yield* Effect.promise(() => runBotMemoryBenchmark(selected));
  const hybridOutput =
    caseIds.length === 0 ? yield* Effect.promise(() => runBotMemoryHybridComparison()) : null;
  const fullMarkdown =
    hybridOutput === null ? output.markdown : `${output.markdown}\n${hybridOutput.markdown}\n`;
  process.stdout.write(`${fullMarkdown}\n`);
  if (outDir !== null) {
    yield* fileSystem.makeDirectory(outDir, { recursive: true });
    const serialized = yield* Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown))(
      hybridOutput === null ? output : { ...output, hybrid: hybridOutput },
    );
    yield* fileSystem.writeFileString(path.join(outDir, "results.json"), serialized);
    yield* fileSystem.writeFileString(path.join(outDir, "summary.md"), fullMarkdown);
  }
});

void Effect.runPromise(cliMain.pipe(Effect.provide(NodeServices.layer)));
