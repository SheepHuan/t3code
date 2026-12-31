// oxlint-disable effecttsgo/node-builtin-import -- CLI online status uses a real loopback HTTP server.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  BotDiagnosticsSummary,
  EnvironmentAuthInvalidError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type BotMemorySummarySnapshot,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogSnapshot,
  type BotWatchdogTargetSnapshot,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  botLaneThreadIdFor,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as BotHttp from "../assistant/http.ts";
import { readLocalBotDiagnostics } from "../assistant/botDiagnosticsLocal.ts";
import * as AuthHttp from "../auth/http.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  readBotDiagnostics,
  sanitizeBotDiagnostics,
  type BotDeliveryBlockerSummary,
  type BotDiagnosticsSanitizeInput,
  type BotSupervisedThreadSummary,
  type BotTodoSummary,
} from "../assistant/botStatus.ts";
import * as BotMemoryService from "../assistant/BotMemoryService.ts";
import * as BotSupervisionLaneService from "../assistant/BotSupervisionLaneService.ts";
import * as BotWatchdogService from "../assistant/BotWatchdogService.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { botCommand, botStatusCommand, formatBotDiagnosticsText } from "./bot.ts";
import { resolveCliAuthConfig } from "./config.ts";

const NOW_ISO = "2026-12-30T00:00:00.000Z";
const FUTURE_MUTED_UNTIL = "2100-01-01T00:00:00.000Z";
const FUTURE_MUTED_UNTIL_MS = Date.parse(FUTURE_MUTED_UNTIL);
const PAST_MUTED_UNTIL_MS = 0;

const SECRET_TITLE = "Fix secret API key sk-123456";
const SECRET_LANE_PATH = "/Users/alice/secret/lanes/thread-1.md";
const SECRET_ERROR = "boom at /Users/alice/secret/app.ts:42 sk-987654";
const SECRET_MEMORY = "TOP_SECRET_MEMORY_MARKDOWN_CONTENT";
const SECRET_APPROVAL_PROMPT = "approval prompt sk-approval-777";
const SECRET_USER_MESSAGE = "user message sk-user-555";
const SECRET_ISSUE_URL = "https://tracker.invalid/secret/issue/42";
const SECRET_BRANCH = "feat/secret-branch-987";
const SECRET_LANE_GOAL = "secret goal body sk-goal-333";
const SECRET_LANE_CONSTRAINT = "secret constraint body";
const SECRET_LANE_PROGRESS = "secret progress body";
const SECRET_DELIVERY_SUMMARY = "delivery blocker secret summary";
const ALL_SECRETS = [
  SECRET_TITLE,
  SECRET_LANE_PATH,
  SECRET_ERROR,
  SECRET_MEMORY,
  SECRET_APPROVAL_PROMPT,
  SECRET_USER_MESSAGE,
  SECRET_ISSUE_URL,
  SECRET_BRANCH,
  SECRET_LANE_GOAL,
  SECRET_LANE_CONSTRAINT,
  SECRET_LANE_PROGRESS,
  SECRET_DELIVERY_SUMMARY,
  "sk-123456",
  "sk-987654",
  "/Users/alice/secret",
];

const assertNoSecrets = (value: string, label: string) => {
  for (const secret of ALL_SECRETS) {
    assert.notInclude(value, secret, `${label} must not leak ${secret}`);
  }
};

function makeWatchdogTarget(
  overrides: Partial<BotWatchdogTargetSnapshot> = {},
): BotWatchdogTargetSnapshot {
  return {
    threadId: ThreadId.make("thread:1"),
    title: SECRET_TITLE,
    targetKind: "supervised_thread",
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    maxRecoveryAttempts: 3,
    lastErrorFingerprint: "fingerprint-secret",
    lastErrorSummary: SECRET_ERROR,
    nextRetryAt: null,
    mutedUntil: null,
    lastCheckedAt: NOW_ISO,
    lastRecoveredAt: null,
    lanePath: SECRET_LANE_PATH,
    confirmationReason: null,
    tier2Status: "idle",
    tier2CheckedAt: null,
    tier2Summary: `tier2 ${SECRET_ERROR}`,
    ...overrides,
  };
}

function makeWatchdogSnapshot(): BotWatchdogSnapshot {
  return {
    enabled: true,
    tier1IntervalSeconds: 45,
    tier2Enabled: true,
    updatedAt: NOW_ISO,
    botTarget: makeWatchdogTarget({
      threadId: ThreadId.make("bot:main"),
      targetKind: "bot_router",
      healthStatus: "degraded",
      faultKind: "bot_self_unhealthy",
      confirmationReason: `confirm ${SECRET_ERROR}`,
    }),
    targets: [
      makeWatchdogTarget({ threadId: ThreadId.make("thread:1") }),
      makeWatchdogTarget({
        threadId: ThreadId.make("thread:2"),
        healthStatus: "degraded",
        circuitState: "open",
        faultKind: "silent_stall",
        recoveryCount: 2,
      }),
      makeWatchdogTarget({
        threadId: ThreadId.make("thread:3"),
        healthStatus: "muted",
        mutedUntil: FUTURE_MUTED_UNTIL,
      }),
    ],
    logs: [
      {
        id: "log:1",
        at: NOW_ISO,
        threadId: ThreadId.make("thread:2"),
        targetKind: "supervised_thread",
        action: "probe",
        faultKind: null,
        fingerprint: "fp-secret",
        message: SECRET_ERROR,
      },
      {
        id: "log:2",
        at: NOW_ISO,
        threadId: ThreadId.make("thread:2"),
        targetKind: "supervised_thread",
        action: "auto_resume",
        faultKind: "silent_stall",
        fingerprint: "fp-secret",
        message: SECRET_ERROR,
      },
    ],
  };
}

function makeInboxItem(
  index: number,
  overrides: Partial<BotRouterInboxItem> = {},
): BotRouterInboxItem {
  const targetThreadId = ThreadId.make(`thread:${index}`);
  return {
    id: `bot-router-inbox:${index}`,
    kind: "approval",
    targetThreadId,
    targetTitle: SECRET_TITLE,
    laneThreadId: botLaneThreadIdFor(targetThreadId),
    summary: SECRET_ERROR,
    detail: SECRET_USER_MESSAGE,
    requestId: RuntimeRequestId.make(`request:${index}`),
    createdAt: NOW_ISO,
    resolvedAt: null,
    recentMessages: [{ role: "user", text: SECRET_USER_MESSAGE, createdAt: NOW_ISO }],
    approval: {
      requestId: RuntimeRequestId.make(`request:${index}`),
      requestKind: "permission",
      prompt: SECRET_APPROVAL_PROMPT,
      responseCapability: "live",
    },
    ...overrides,
  };
}

function makeLaneSummary(
  targetThreadId: string,
  overrides: Partial<BotSupervisionLaneSummary> = {},
): BotSupervisionLaneSummary {
  const target = ThreadId.make(targetThreadId);
  return {
    targetThreadId: target,
    laneThreadId: botLaneThreadIdFor(target),
    targetTitle: SECRET_TITLE,
    laneStatus: "running",
    laneExists: true,
    bypassedEventCount: 3,
    escalatedEventCount: 1,
    lastEventAt: NOW_ISO,
    lastEventSummary: SECRET_ERROR,
    lanePath: SECRET_LANE_PATH,
    targetStatus: "running",
    targetHasPendingApprovals: false,
    targetHasPendingUserInput: false,
    ...overrides,
  };
}

function makeRouterOverview(): BotRouterOverviewSnapshot {
  const inboxItems: Array<BotRouterInboxItem> = [];
  for (let index = 0; index < 21; index += 1) {
    inboxItems.push(
      makeInboxItem(index, {
        kind: index === 0 ? "lane_attention" : "watchdog_circuit_open",
        ...(index === 0
          ? {
              watchdog: { faultKind: "silent_stall" },
              laneAttention: { reason: "lane_blocker", detail: SECRET_ERROR },
            }
          : {}),
      }),
    );
  }
  inboxItems.push(makeInboxItem(99, { kind: "mention", resolvedAt: "2026-12-30T00:01:00.000Z" }));
  return {
    enabled: true,
    botThreadId: ThreadId.make("bot:main"),
    routerContextTokens: 120,
    routerContextWindowTokens: 200,
    totalBypassedEventCount: 3,
    totalEscalatedEventCount: 2,
    inboxItems,
    lanes: [
      makeLaneSummary("thread:1"),
      makeLaneSummary("thread:2", {
        laneThreadId: botLaneThreadIdFor(ThreadId.make("thread:2")),
        laneStatus: "failed",
        laneExists: false,
        targetStatus: "failed",
        bypassedEventCount: 0,
        lastEventAt: null,
      }),
    ],
    updatedAt: NOW_ISO,
  };
}

function makeSupervisedThread(
  overrides: Partial<BotSupervisedThreadSummary> = {},
): BotSupervisedThreadSummary {
  return {
    threadId: ThreadId.make("thread:1"),
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    link: `https://t3.invalid/${SECRET_BRANCH}`,
    branch: SECRET_BRANCH,
    status: "running",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    watchedPullRequests: [],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeDeliveryBlocker(
  overrides: Partial<BotDeliveryBlockerSummary> = {},
): BotDeliveryBlockerSummary {
  return {
    workItemId: "work:1",
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    provider: "github",
    issueId: "issue:1",
    issueUrl: SECRET_ISSUE_URL,
    reason: "needs_confirmation",
    progress: "needs_confirmation",
    summary: SECRET_DELIVERY_SUMMARY,
    version: 1,
    scopeRevision: 1,
    requiredPullRequests: 1,
    mergedPullRequests: 1,
    changedServices: 0,
    releasedServices: 0,
    threadIds: [ThreadId.make("thread:1")],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeTodo(overrides: Partial<BotTodoSummary> = {}): BotTodoSummary {
  return {
    workItemId: "work:todo",
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    status: "todo",
    priority: "P1",
    threadIds: [],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeMemorySummary(): BotMemorySummarySnapshot {
  return {
    totalActive: 5,
    pinnedCount: 2,
    scopeCounts: { global: 1, tag: 1, repo: 2, env: 1 },
    pinnedItems: [
      {
        id: "memory:1" as never,
        scopeKind: "global",
        scopeKey: "global",
        kind: "fact" as never,
        summary: SECRET_MEMORY,
        pinned: true,
        trust: "verified" as never,
        confidence: 1,
        sourceThreadId: null,
        updatedAt: NOW_ISO,
      },
    ],
    lastDreamAt: null,
  };
}

function makeSanitizeInput(): BotDiagnosticsSanitizeInput {
  return {
    source: "live-server",
    generatedAt: NOW_ISO,
    server: { running: true, pid: 1234, version: "1.2.3" },
    settings: {
      botEnabled: true,
      botThreadId: ThreadId.make("bot:main"),
      botGlobalSupervision: true,
      botAutoRemediate: true,
      botWatchedThreadIds: [ThreadId.make("thread:1"), ThreadId.make("thread:2")],
      botExcludedThreadIds: [ThreadId.make("thread:3")],
    },
    supervisedThreads: [
      makeSupervisedThread({
        threadId: ThreadId.make("thread:1"),
        hasPendingApprovals: true,
        watchedPullRequests: [
          {
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
          },
        ],
      }),
      makeSupervisedThread({
        threadId: ThreadId.make("thread:2"),
        status: "failed",
        hasPendingUserInput: true,
      }),
    ],
    deliveryBlockers: [makeDeliveryBlocker()],
    todos: [makeTodo()],
    memorySummary: makeMemorySummary(),
    memoryExists: true,
    watchdog: makeWatchdogSnapshot(),
    routerOverview: makeRouterOverview(),
  };
}

const decodeSummary = Schema.decodeUnknownSync(Schema.toCodecJson(BotDiagnosticsSummary));

describe("sanitizeBotDiagnostics", () => {
  it("aggregates redacted counts and never leaks secrets", () => {
    const summary = sanitizeBotDiagnostics(makeSanitizeInput());
    assert.doesNotThrow(() => decodeSummary(summary));

    assert.equal(summary.source, "live-server");
    assert.deepStrictEqual(summary.server, { running: true, pid: 1234, version: "1.2.3" });
    assert.equal(summary.bot.enabled, true);
    assert.equal(summary.bot.configured, true);
    assert.equal(summary.bot.botThreadId, ThreadId.make("bot:main"));
    assert.equal(summary.bot.watchedThreadCount, 2);
    assert.equal(summary.bot.excludedThreadCount, 1);
    assert.equal(summary.bot.supervisedThreadCount, 2);
    assert.deepStrictEqual(summary.bot.supervisedStatusCounts, { running: 1, failed: 1 });
    assert.equal(summary.bot.pendingApprovalCount, 1);
    assert.equal(summary.bot.pendingUserInputCount, 1);
    assert.equal(summary.bot.watchedPullRequestCount, 1);
    assert.equal(summary.bot.openDeliveryBlockerCount, 1);
    assert.deepStrictEqual(summary.bot.deliveryBlockerReasonCounts, { needs_confirmation: 1 });
    assert.equal(summary.bot.openTodoCount, 1);
    assert.deepStrictEqual(summary.bot.memory, { exists: true, totalActive: 5, pinnedCount: 2 });

    assert.isNotNull(summary.watchdog);
    const watchdog = summary.watchdog!;
    assert.equal(watchdog.targetCount, 3);
    assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1, degraded: 1, muted: 1 });
    assert.equal(watchdog.openCircuitCount, 1);
    assert.equal(watchdog.mutedCount, 1);
    assert.deepStrictEqual(
      watchdog.unhealthyTargets.map((target) => target.threadId),
      [ThreadId.make("thread:2"), ThreadId.make("thread:3")],
    );
    assert.equal(watchdog.botTarget?.threadId, ThreadId.make("bot:main"));
    assert.equal(watchdog.botTarget?.hasConfirmationReason, true);
    assert.equal(watchdog.recentLogCount, 2);
    assert.deepStrictEqual(watchdog.recentLogActionCounts, { probe: 1, auto_resume: 1 });
    assert.equal(watchdog.tier2Enabled, true);

    assert.isNotNull(summary.inbox);
    const inbox = summary.inbox!;
    assert.equal(inbox.unresolvedCount, 21);
    assert.equal(inbox.resolvedCount, 1);
    assert.equal(inbox.items.length, 20);
    assert.deepStrictEqual(inbox.byKind, {
      lane_attention: 1,
      watchdog_circuit_open: 20,
    });
    const firstItem = inbox.items[0]!;
    assert.equal(firstItem.kind, "lane_attention");
    assert.equal(firstItem.watchdogFaultKind, "silent_stall");
    assert.equal(firstItem.laneAttentionReason, "lane_blocker");

    assert.isNotNull(summary.lanes);
    const lanes = summary.lanes!;
    assert.equal(lanes.routerContextTokens, 120);
    assert.equal(lanes.routerContextWindowTokens, 200);
    assert.equal(lanes.totalLaneCount, 2);
    assert.equal(lanes.activeLaneCount, 1);
    assert.equal(lanes.failedLaneCount, 1);
    assert.equal(lanes.totalBypassedEventCount, 3);
    assert.equal(lanes.totalEscalatedEventCount, 2);
    assert.deepStrictEqual(lanes.byLaneStatus, { running: 1, failed: 1 });
    assert.equal(lanes.items.length, 2);

    assertNoSecrets(JSON.stringify(summary), "summary JSON");
    assertNoSecrets(formatBotDiagnosticsText(summary), "formatted text");
    const text = formatBotDiagnosticsText(summary);
    assert.include(text, "source: live-server");
    assert.include(text, "Watchdog");
    assert.include(text, "Inbox");
    assert.include(text, "Lanes");
  });

  it("does not count expired watchdog mutes as muted or unhealthy", () => {
    const input = {
      ...makeSanitizeInput(),
      watchdog: {
        ...makeWatchdogSnapshot(),
        targets: [
          makeWatchdogTarget({
            threadId: ThreadId.make("thread:expired"),
            healthStatus: "muted",
            mutedUntil: "2026-12-29T23:59:59.000Z",
          }),
          makeWatchdogTarget({
            threadId: ThreadId.make("thread:expired-open"),
            healthStatus: "muted",
            circuitState: "open",
            mutedUntil: "2026-12-29T00:00:00.000Z",
          }),
        ],
      },
    };
    const summary = sanitizeBotDiagnostics(input);
    const watchdog = summary.watchdog!;
    assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1, circuit_open: 1 });
    assert.equal(watchdog.mutedCount, 0);
    assert.deepStrictEqual(
      watchdog.unhealthyTargets.map((target) => [
        target.threadId,
        target.healthStatus,
        target.muted,
        target.mutedUntil,
      ]),
      [[ThreadId.make("thread:expired-open"), "circuit_open", false, null]],
    );
  });
});

function makeServiceLayers(input: {
  readonly baseDir: string;
  readonly shell: OrchestrationV2ThreadShell;
  readonly watchdog: BotWatchdogSnapshot;
  readonly overview: BotRouterOverviewSnapshot;
  readonly memory: BotMemorySummarySnapshot;
  readonly config?: ServerConfig.ServerConfig["Service"];
}) {
  const configLayer = Layer.succeed(
    ServerConfig.ServerConfig,
    input.config ?? ({ baseDir: input.baseDir } as never),
  );
  const settingsLayer = ServerSettings.layerTest({
    botEnabled: true,
    botThreadId: ThreadId.make("bot:main"),
    botGlobalSupervision: true,
    botAutoRemediate: true,
    botWatchedThreadIds: [ThreadId.make("thread:1")],
    botExcludedThreadIds: [ThreadId.make("thread:3")],
  });
  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [input.shell],
        archivedThreads: [],
      }),
  } as never);
  const watchdogLayer = Layer.succeed(
    BotWatchdogService.BotWatchdogService,
    BotWatchdogService.BotWatchdogService.of({
      start: () => Effect.void,
      probeOnce: () => Effect.void,
      handleThreadMilestone: () => Effect.void,
      getSnapshot: () => Effect.succeed(input.watchdog),
      performAction: () => Effect.die("unused"),
      isCircuitOpen: () => Effect.succeed(false),
      isMuted: () => Effect.succeed(false),
    }),
  );
  const laneLayer = Layer.succeed(
    BotSupervisionLaneService.BotSupervisionLaneService,
    BotSupervisionLaneService.BotSupervisionLaneService.of({
      getRouterOverview: () => Effect.succeed(input.overview),
    } as never),
  );
  const memoryLayer = Layer.succeed(
    BotMemoryService.BotMemoryService,
    BotMemoryService.BotMemoryService.of({
      getL0Summary: () => Effect.succeed(input.memory),
    } as never),
  );
  return Layer.mergeAll(
    configLayer,
    settingsLayer,
    threadsLayer,
    watchdogLayer,
    laneLayer,
    memoryLayer,
    NodeServices.layer,
  );
}

function makeShell(): OrchestrationV2ThreadShell {
  const id = ThreadId.make("thread:1");
  return {
    id,
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    branch: SECRET_BRANCH,
    status: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request:1"),
      kind: "permission",
      createdAt: DateTime.makeUnsafe(0),
    },
    pullRequests: [],
    linkedPullRequest: null,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    deletedAt: null,
    archivedAt: null,
    worktreePath: null,
    updatedAt: DateTime.makeUnsafe(0),
  } as unknown as OrchestrationV2ThreadShell;
}

describe("readBotDiagnostics", () => {
  it.effect("returns redacted live diagnostics from server services", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-diagnostics-live-" });
      const layers = makeServiceLayers({
        baseDir,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const summary = yield* readBotDiagnostics().pipe(Effect.provide(layers));

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "live-server");
      assert.equal(summary.server.running, true);
      assert.equal(summary.server.pid, process.pid);
      assert.equal(summary.bot.supervisedThreadCount, 1);
      assert.equal(summary.bot.pendingApprovalCount, 1);
      assert.deepStrictEqual(summary.bot.memory, {
        exists: true,
        totalActive: 5,
        pinnedCount: 2,
      });
      assert.equal(summary.watchdog?.targetCount, 3);
      assert.equal(summary.inbox?.unresolvedCount, 21);
      assert.equal(summary.lanes?.totalLaneCount, 2);

      assertNoSecrets(JSON.stringify(summary), "readBotDiagnostics JSON");
      assertNoSecrets(formatBotDiagnosticsText(summary), "readBotDiagnostics text");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const collectPaths = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const out: Array<string> = [];
  const walk = (dir: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entries = (yield* fs
        .readDirectory(dir)
        .pipe(Effect.orElseSucceed(() => []))).toSorted();
      for (const entry of entries) {
        const full = path.join(dir, entry);
        const stat = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) continue;
        out.push(`${path.relative(root, full)}|${stat.type}`);
        if (stat.type === "Directory") yield* walk(full);
      }
    });
  yield* walk(root);
  return out;
});

const settingsFixture = {
  botEnabled: true,
  botThreadId: "bot:main",
  botGlobalSupervision: true,
  botAutoRemediate: false,
  botWatchedThreadIds: ["thread:1", "thread:2"],
  botExcludedThreadIds: ["thread:3"],
};

const watchdogStateFixture = {
  version: 1,
  targets: [
    {
      threadId: "thread:healthy",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "healthy",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: null,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:degraded",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "degraded",
      circuitState: "open",
      faultKind: "silent_stall",
      recoveryCount: 2,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: { "fp-secret": 2 },
      nextRetryAtMs: 1_700_000_000_000,
      mutedUntilMs: null,
      confirmationReason: `confirm ${SECRET_ERROR}`,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:muted",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "muted",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: FUTURE_MUTED_UNTIL_MS,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:expired-mute",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "muted",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: PAST_MUTED_UNTIL_MS,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "bot:main",
      title: SECRET_TITLE,
      targetKind: "bot_router",
      healthStatus: "degraded",
      circuitState: "closed",
      faultKind: "bot_self_unhealthy",
      recoveryCount: 1,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: null,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: 1_700_000_000_000,
    },
  ],
};

const inboxStateFixture = {
  version: 1,
  entries: [
    {
      id: "bot-router-inbox:1",
      kind: "lane_attention",
      dedupeKey: "lane:1",
      targetThreadId: "thread:1",
      targetTitle: SECRET_TITLE,
      laneThreadId: "bot:lane:thread:1",
      summary: SECRET_ERROR,
      detail: SECRET_USER_MESSAGE,
      requestId: null,
      createdAtMs: 1_700_000_000_000,
      resolvedAtMs: null,
      updatedSeq: 1,
      watchdog: { faultKind: "silent_stall", withheldReason: SECRET_ERROR },
      laneAttention: { reason: "lane_blocker", detail: SECRET_ERROR },
    },
    {
      id: "bot-router-inbox:2",
      kind: "watchdog_circuit_open",
      dedupeKey: "watchdog:2",
      targetThreadId: "thread:2",
      targetTitle: SECRET_TITLE,
      laneThreadId: null,
      summary: SECRET_ERROR,
      detail: null,
      requestId: null,
      createdAtMs: 1_700_000_001_000,
      resolvedAtMs: null,
      updatedSeq: 2,
    },
    {
      id: "bot-router-inbox:3",
      kind: "mention",
      dedupeKey: "mention:3",
      targetThreadId: "thread:3",
      targetTitle: SECRET_TITLE,
      laneThreadId: null,
      summary: SECRET_USER_MESSAGE,
      detail: null,
      requestId: null,
      createdAtMs: 1_700_000_002_000,
      resolvedAtMs: 1_700_000_003_000,
      updatedSeq: 3,
    },
  ],
};

const laneMarkdown = (input: {
  readonly targetThreadId: string;
  readonly laneThreadId: string;
  readonly status: string;
}) =>
  [
    `# Bot Lane: ${SECRET_TITLE}`,
    "",
    `- Thread ID: ${input.targetThreadId}`,
    `- Lane Thread ID: ${input.laneThreadId}`,
    "- Project ID: project:1",
    `- Branch: ${SECRET_BRANCH}`,
    `- Status: ${input.status}`,
    "- Updated At: 2026-12-30T00:00:00.000Z",
    "",
    "## Goal",
    "",
    SECRET_LANE_GOAL,
    "",
    "## User Constraints",
    "",
    SECRET_LANE_CONSTRAINT,
    "",
    "## Checkpoints & Progress",
    "",
    `- Progress: ${SECRET_LANE_PROGRESS}`,
    "",
    "## Watchdog State",
    "",
    `- Last error summary: ${SECRET_ERROR}`,
    "",
  ].join("\n");

describe("readLocalBotDiagnostics", () => {
  it.effect("degrades safely on an empty directory without creating any files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-empty-" });
      const before = yield* collectPaths(baseDir);

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "userdata", "settings.json"),
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, true);
      assert.equal(summary.bot.configured, false);
      assert.equal(summary.bot.botThreadId, null);
      assert.equal(summary.bot.memory.exists, false);
      assert.equal(summary.watchdog, null);
      assert.equal(summary.inbox, null);
      assert.equal(summary.lanes, null);
      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("parses persisted files read-only without leaking secrets or writing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-full-" });
      const settingsDir = path.join(baseDir, "userdata");
      const settingsPath = path.join(settingsDir, "settings.json");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify(settingsFixture, null, 2));

      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "MEMORY.md"), `# Memory\n${SECRET_MEMORY}\n`);
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify(watchdogStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify(inboxStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-a.md"),
        laneMarkdown({
          targetThreadId: "thread:a",
          laneThreadId: "bot:lane:thread:a",
          status: "running",
        }),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-b.md"),
        laneMarkdown({
          targetThreadId: "thread:b",
          laneThreadId: "-",
          status: "failed",
        }),
      );

      const before = yield* collectPaths(baseDir);
      const settingsBefore = yield* fs.readFileString(settingsPath);

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath,
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, true);
      assert.equal(summary.bot.configured, true);
      assert.equal(summary.bot.botThreadId, ThreadId.make("bot:main"));
      assert.equal(summary.bot.globalSupervision, true);
      assert.equal(summary.bot.autoRemediate, false);
      assert.equal(summary.bot.watchedThreadCount, 2);
      assert.equal(summary.bot.excludedThreadCount, 1);
      assert.equal(summary.bot.memory.exists, true);
      assert.equal(summary.bot.memory.totalActive, null);
      assert.equal(summary.bot.memory.pinnedCount, null);

      assert.isNotNull(summary.watchdog);
      const watchdog = summary.watchdog!;
      assert.equal(watchdog.enabled, true);
      assert.equal(watchdog.targetCount, 4);
      assert.deepStrictEqual(watchdog.healthCounts, { healthy: 2, degraded: 1, muted: 1 });
      assert.equal(watchdog.openCircuitCount, 1);
      assert.equal(watchdog.mutedCount, 1);
      assert.equal(watchdog.unhealthyTargets.length, 2);
      assert.equal(watchdog.unhealthyTargets[0]?.threadId, ThreadId.make("thread:degraded"));
      assert.equal(watchdog.unhealthyTargets[0]?.hasConfirmationReason, true);
      assert.equal(watchdog.unhealthyTargets[1]?.threadId, ThreadId.make("thread:muted"));
      assert.equal(watchdog.unhealthyTargets[1]?.muted, true);
      assert.equal(watchdog.unhealthyTargets[1]?.mutedUntil, FUTURE_MUTED_UNTIL);
      assert.equal(watchdog.botTarget?.threadId, ThreadId.make("bot:main"));
      assert.equal(watchdog.botTarget?.faultKind, "bot_self_unhealthy");
      assert.equal(watchdog.botTarget?.lastRecoveredAt, "2023-11-14T22:13:20.000Z");
      assert.equal(watchdog.updatedAt !== null, true);

      assert.isNotNull(summary.inbox);
      const inbox = summary.inbox!;
      assert.equal(inbox.unresolvedCount, 2);
      assert.equal(inbox.resolvedCount, 1);
      assert.deepStrictEqual(inbox.byKind, {
        lane_attention: 1,
        watchdog_circuit_open: 1,
      });
      assert.equal(inbox.items.length, 2);
      assert.equal(inbox.items[0]?.kind, "watchdog_circuit_open");
      assert.equal(inbox.items[1]?.kind, "lane_attention");
      assert.equal(inbox.items[1]?.watchdogFaultKind, "silent_stall");
      assert.equal(inbox.items[1]?.laneAttentionReason, "lane_blocker");
      assert.equal(inbox.items[1]?.createdAt, "2023-11-14T22:13:20.000Z");

      assert.isNotNull(summary.lanes);
      const lanes = summary.lanes!;
      assert.equal(lanes.totalLaneCount, 2);
      assert.equal(lanes.activeLaneCount, 0);
      assert.equal(lanes.failedLaneCount, 1);
      assert.deepStrictEqual(lanes.byLaneStatus, { unknown: 2 });
      assert.equal(lanes.items.length, 2);
      assert.equal(lanes.items[0]?.targetThreadId, ThreadId.make("thread:a"));
      assert.equal(lanes.items[0]?.laneThreadId, ThreadId.make("bot:lane:thread:a"));
      assert.equal(lanes.items[0]?.laneExists, true);
      assert.equal(lanes.items[0]?.laneStatus, null);
      assert.equal(lanes.items[0]?.targetStatus, "running");
      assert.equal(lanes.items[0]?.lastEventAt, "2026-12-30T00:00:00.000Z");
      assert.equal(lanes.items[1]?.laneThreadId, null);
      assert.equal(lanes.items[1]?.laneExists, false);
      assert.equal(lanes.items[1]?.laneStatus, null);
      assert.equal(lanes.items[1]?.targetStatus, "failed");

      assertNoSecrets(JSON.stringify(summary), "local diagnostics JSON");
      assertNoSecrets(formatBotDiagnosticsText(summary), "local diagnostics text");
      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      assert.equal(yield* fs.readFileString(settingsPath), settingsBefore);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed on corrupt persisted settings and state files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-corrupt-" });
      const settingsDir = path.join(baseDir, "userdata");
      const settingsPath = path.join(settingsDir, "settings.json");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(settingsPath, "{not valid json");
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fs.makeDirectory(botDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "watchdog-state.json"), "{broken");
      yield* fs.writeFileString(path.join(botDir, "router-inbox-state.json"), "[not json");

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath,
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, false);
      assert.equal(summary.bot.configured, false);
      assert.equal(summary.watchdog, null);
      assert.equal(summary.inbox, null);
      const text = formatBotDiagnosticsText(summary);
      assert.include(text, "Watchdog: unavailable");
      assert.include(text, "Inbox: unavailable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

class BotTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.bot) {}

describe("BotHttp diagnostics endpoint", () => {
  it.effect("requires auth and orchestration read scope and returns redacted JSON", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-http-" });
      let mode: "ok" | "noScope" | "noAuth" = "ok";

      const authLayer = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.gen(function* () {
          if (mode === "noAuth") {
            return yield* new EnvironmentAuthInvalidError({
              code: "auth_invalid",
              reason: "missing_credential",
              traceId: "test-trace",
            });
          }
          const scopes: ReadonlyArray<AuthEnvironmentScope> =
            mode === "ok" ? [AuthOrchestrationReadScope] : [];
          return yield* effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("test-session"),
              subject: "test",
              method: "bearer-access-token",
              scopes: new Set(scopes),
            }),
          );
        }),
      );
      const services = makeServiceLayers({
        baseDir,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const routes = HttpApiBuilder.layer(BotTestApi).pipe(
        Layer.provide(BotHttp.layer),
        Layer.provideMerge(services),
        Layer.provide(authLayer),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const getDiagnostics = () =>
        Effect.promise(() => handler(new Request("http://localhost/api/bot/diagnostics")));

      const okResponse = yield* getDiagnostics();
      assert.equal(okResponse.status, 200);
      const body = yield* Effect.promise(() => okResponse.json());
      const summary = decodeSummary(body);
      assert.equal(summary.source, "live-server");
      assert.equal(summary.bot.supervisedThreadCount, 1);
      assertNoSecrets(JSON.stringify(body), "HTTP diagnostics JSON");

      mode = "noScope";
      const forbidden = yield* getDiagnostics();
      assert.equal(forbidden.status, 403);

      mode = "noAuth";
      const unauthorized = yield* getDiagnostics();
      assert.equal(unauthorized.status, 401);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const runBotCli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* Command.runWith(botCommand, { version: "0.0.0" })(args);
    return (yield* TestConsole.logLines).filter((line): line is string => typeof line === "string");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerCliRuntime,
        Layer.fresh(TestConsole.layer),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
      ),
    ),
  );

describe("t3 bot status CLI", () => {
  it.effect("prints offline JSON and text without secrets or writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-" });
      const settingsDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(settingsDir, "settings.json"),
        JSON.stringify(settingsFixture, null, 2),
      );
      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "MEMORY.md"), SECRET_MEMORY);
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify(watchdogStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify(inboxStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-a.md"),
        laneMarkdown({
          targetThreadId: "thread:a",
          laneThreadId: "bot:lane:thread:a",
          status: "running",
        }),
      );
      const before = yield* collectPaths(baseDir);

      const jsonLines = yield* runBotCli(["status", "--base-dir", baseDir, "--offline", "--json"]);
      const jsonText = jsonLines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      assert.isTrue(jsonText.length > 0);
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(parsed.source, "local-files");
      assert.equal(parsed.server.running, false);
      assert.equal(parsed.bot.botThreadId, ThreadId.make("bot:main"));
      assert.equal(parsed.watchdog?.targetCount, 4);
      assert.equal(parsed.inbox?.unresolvedCount, 2);
      assert.equal(parsed.lanes?.totalLaneCount, 1);
      assertNoSecrets(jsonText, "CLI JSON output");

      const textLines = yield* runBotCli(["status", "--base-dir", baseDir, "--offline"]);
      const text = textLines.find((line) => line.includes("Bot diagnostics")) ?? "";
      assert.include(text, "source: local-files");
      assert.include(text, "Watchdog");
      assert.include(text, "Inbox");
      assert.include(text, "Lanes");
      assertNoSecrets(text, "CLI text output");

      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      assert.isFalse(yield* fs.exists(path.join(settingsDir, "statev2.sqlite")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("formatBotDiagnosticsText renders empty sections cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-format-" });
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      const text = formatBotDiagnosticsText(summary);
      assert.include(text, "Watchdog: unavailable");
      assert.include(text, "Inbox: unavailable");
      assert.include(text, "Lanes: unavailable");
      assert.isDefined(botStatusCommand);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to local files when the recorded live server is unreachable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-unreachable-" });
      yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
      const port = yield* Effect.callback<number>((resume) => {
        const probe = NodeHttp.createServer();
        probe.listen(0, "127.0.0.1", () => {
          const address = probe.address();
          if (address === null || typeof address === "string") {
            probe.close();
            resume(Effect.die(new Error("Expected a TCP address")));
            return;
          }
          const { port: freePort } = address;
          probe.close(() => resume(Effect.succeed(freePort)));
        });
      });
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port,
      });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: { ...state, pid: process.pid },
      });

      const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(parsed.source, "local-files");
      assert.equal(parsed.server.running, true);
      assert.equal(parsed.bot.enabled, true);
      assert.equal(parsed.watchdog, null);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("uses the live HTTP diagnostics endpoint with real auth when a server runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-live-" });
      yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none(), {
        quietLogs: true,
        prepareDirectories: false,
      }).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );
      const services = makeServiceLayers({
        baseDir,
        config,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const environmentAuthLayer = EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(SqlitePersistence.layerConfig),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provide(ServerConfig.layer(config)),
      );
      const routes = HttpApiBuilder.layer(BotTestApi).pipe(
        Layer.provide(BotHttp.layer),
        Layer.provideMerge(services),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provideMerge(environmentAuthLayer),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            const host = request.headers.host ?? "127.0.0.1";
            const headers = new Headers();
            for (const [key, value] of Object.entries(request.headers)) {
              if (typeof value === "string") headers.set(key, value);
              else if (Array.isArray(value)) {
                for (const entry of value) headers.append(key, entry);
              }
            }
            const webRequest = new Request(`http://${host}${request.url ?? "/"}`, {
              method: request.method ?? "GET",
              headers,
            });
            void handler(webRequest).then(
              async (webResponse) => {
                response.writeHead(
                  webResponse.status,
                  Object.fromEntries(webResponse.headers.entries()),
                );
                response.end(Buffer.from(await webResponse.arrayBuffer()));
              },
              (error: unknown) => {
                response.writeHead(500);
                response.end(String(error));
              },
            );
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.sync(() => {
            listening.closeAllConnections();
            listening.close();
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      const port = address !== null && typeof address !== "string" ? address.port : 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port,
      });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: { ...state, pid: process.pid },
      });

      const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      assert.isTrue(jsonText.length > 0);
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(parsed.source, "live-server");
      assert.equal(parsed.server.running, true);
      assert.equal(parsed.bot.supervisedThreadCount, 1);
      assert.equal(parsed.inbox?.unresolvedCount, 21);
      assertNoSecrets(jsonText, "live CLI JSON output");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
