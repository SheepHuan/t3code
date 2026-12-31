import { AuthOrchestrationReadScope, BotDiagnosticsSummary } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import { readLocalBotDiagnostics } from "../assistant/botDiagnosticsLocal.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

const LIVE_DIAGNOSTICS_TIMEOUT = Duration.seconds(10);
const encodePrettySummary = Schema.encodeEffect(fromJsonStringPretty(BotDiagnosticsSummary));

const formatCounts = (counts: Readonly<Record<string, number>>): string => {
  const entries = Object.entries(counts).toSorted(([left], [right]) => left.localeCompare(right));
  return entries.length === 0
    ? "(none)"
    : entries.map(([key, value]) => `${key}=${value}`).join(", ");
};

const formatNullable = (value: string | number | boolean | null): string =>
  value === null ? "-" : String(value);

/** Pure text renderer for `t3 bot status`, showing only the already-redacted summary. */
export function formatBotDiagnosticsText(summary: BotDiagnosticsSummary): string {
  const lines: Array<string> = [];
  lines.push(`Bot diagnostics`);
  lines.push(`  source: ${summary.source}`);
  lines.push(`  generated at: ${summary.generatedAt}`);
  lines.push(
    `  server: ${summary.server.running ? "running" : "stopped"}` +
      (summary.server.pid === null ? "" : ` pid=${summary.server.pid}`) +
      (summary.server.version === null ? "" : ` version=${summary.server.version}`),
  );

  const { bot } = summary;
  lines.push(`Bot`);
  lines.push(
    `  enabled=${bot.enabled} configured=${bot.configured} botThread=${formatNullable(bot.botThreadId)}`,
  );
  lines.push(`  globalSupervision=${bot.globalSupervision} autoRemediate=${bot.autoRemediate}`);
  lines.push(
    `  watchedThreads=${bot.watchedThreadCount} excludedThreads=${bot.excludedThreadCount} supervisedThreads=${bot.supervisedThreadCount}`,
  );
  lines.push(`  supervisedStatuses: ${formatCounts(bot.supervisedStatusCounts)}`);
  lines.push(
    `  pendingApprovals=${bot.pendingApprovalCount} pendingUserInput=${bot.pendingUserInputCount} watchedPullRequests=${bot.watchedPullRequestCount}`,
  );
  lines.push(
    `  deliveryBlockers=${bot.openDeliveryBlockerCount} (${formatCounts(bot.deliveryBlockerReasonCounts)}) openTodos=${bot.openTodoCount}`,
  );
  lines.push(
    `  memory: exists=${bot.memory.exists} active=${formatNullable(bot.memory.totalActive)} pinned=${formatNullable(bot.memory.pinnedCount)}`,
  );

  if (summary.watchdog === null) {
    lines.push(`Watchdog: unavailable`);
  } else {
    const watchdog = summary.watchdog;
    lines.push(`Watchdog`);
    lines.push(
      `  enabled=${watchdog.enabled} tier1IntervalSeconds=${formatNullable(watchdog.tier1IntervalSeconds)} tier2Enabled=${formatNullable(watchdog.tier2Enabled)} updatedAt=${formatNullable(watchdog.updatedAt)}`,
    );
    if (watchdog.botTarget !== null) {
      lines.push(
        `  botTarget: ${watchdog.botTarget.threadId} kind=${watchdog.botTarget.targetKind} health=${watchdog.botTarget.healthStatus} circuit=${watchdog.botTarget.circuitState} fault=${formatNullable(watchdog.botTarget.faultKind)} muted=${watchdog.botTarget.muted}`,
      );
    }
    lines.push(
      `  targets=${watchdog.targetCount} health: ${formatCounts(watchdog.healthCounts)} openCircuits=${watchdog.openCircuitCount} muted=${watchdog.mutedCount}`,
    );
    lines.push(
      `  recentLogs=${watchdog.recentLogCount} (${formatCounts(watchdog.recentLogActionCounts)})`,
    );
    lines.push(`  unhealthyTargets=${watchdog.unhealthyTargets.length}`);
    for (const target of watchdog.unhealthyTargets) {
      lines.push(
        `    - ${target.threadId} kind=${target.targetKind} health=${target.healthStatus} circuit=${target.circuitState} fault=${formatNullable(target.faultKind)} recovery=${target.recoveryCount}/${formatNullable(target.maxRecoveryAttempts)} tier2=${formatNullable(target.tier2Status)} muted=${target.muted} confirmation=${target.hasConfirmationReason} nextRetryAt=${formatNullable(target.nextRetryAt)} mutedUntil=${formatNullable(target.mutedUntil)}`,
      );
    }
  }

  if (summary.inbox === null) {
    lines.push(`Inbox: unavailable`);
  } else {
    const inbox = summary.inbox;
    lines.push(`Inbox`);
    lines.push(
      `  unresolved=${inbox.unresolvedCount} resolved=${inbox.resolvedCount} byKind: ${formatCounts(inbox.byKind)}`,
    );
    for (const item of inbox.items) {
      lines.push(
        `    - ${item.id} kind=${item.kind} target=${formatNullable(item.targetThreadId)} lane=${formatNullable(item.laneThreadId)} createdAt=${item.createdAt} fault=${formatNullable(item.watchdogFaultKind)} laneAttention=${formatNullable(item.laneAttentionReason)}`,
      );
    }
  }

  if (summary.lanes === null) {
    lines.push(`Lanes: unavailable`);
  } else {
    const lanes = summary.lanes;
    lines.push(`Lanes`);
    lines.push(
      `  routerContext=${formatNullable(lanes.routerContextTokens)}/${formatNullable(lanes.routerContextWindowTokens)} bypassed=${lanes.totalBypassedEventCount} escalated=${lanes.totalEscalatedEventCount}`,
    );
    lines.push(
      `  total=${lanes.totalLaneCount} active=${lanes.activeLaneCount} failed=${lanes.failedLaneCount} byStatus: ${formatCounts(lanes.byLaneStatus)}`,
    );
    for (const lane of lanes.items) {
      lines.push(
        `    - target=${lane.targetThreadId} lane=${formatNullable(lane.laneThreadId)} exists=${lane.laneExists} status=${formatNullable(lane.laneStatus)} targetStatus=${formatNullable(lane.targetStatus)} bypassed=${lane.bypassedEventCount} escalated=${lane.escalatedEventCount} lastEventAt=${formatNullable(lane.lastEventAt)}`,
      );
    }
  }

  return lines.join("\n");
}

const readLiveBotDiagnostics = Effect.fn("cli.bot.readLiveDiagnostics")(function* (
  origin: string,
  config: ServerConfig.ServerConfig["Service"],
  quietLogs: boolean,
) {
  const minimumLogLevel = quietLogs ? "Error" : config.logLevel;
  // Load the auth layer lazily: offline status must never open auth state or SQLite.
  const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
  const { serverClient } = yield* Effect.promise(() => import("./runningServer.ts"));
  return yield* Effect.gen(function* () {
    const client = yield* serverClient(origin, [AuthOrchestrationReadScope]);
    return yield* client.bot.diagnostics({ headers: {} });
  }).pipe(
    Effect.timeout(LIVE_DIAGNOSTICS_TIMEOUT),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

export const botStatusCommand = Command.make("status", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON instead of text."),
    Flag.withDefault(false),
  ),
  offline: Flag.Boolean("offline").pipe(
    Flag.withDescription("Read local Bot files only, without contacting a running server."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show read-only, redacted Bot status and diagnostics."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: flags.json,
        prepareDirectories: false,
      });
      const minimumLogLevel = flags.json ? "Error" : config.logLevel;
      const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
      );
      const running = Option.isSome(runtimeState);
      const server: BotDiagnosticsSummary["server"] = {
        running,
        pid: running ? runtimeState.value.pid : null,
        version: running ? (runtimeState.value.serverVersion ?? null) : null,
      };

      let summary: BotDiagnosticsSummary | undefined;
      if (running && !flags.offline) {
        summary = yield* readLiveBotDiagnostics(runtimeState.value.origin, config, flags.json).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.undefined,
          ),
        );
      }
      if (summary === undefined) {
        summary = yield* readLocalBotDiagnostics({
          baseDir: config.baseDir,
          settingsPath: config.settingsPath,
          server,
        });
      }

      if (flags.json) {
        yield* Console.log(yield* encodePrettySummary(summary));
        return;
      }
      yield* Console.log(formatBotDiagnosticsText(summary));
    }),
  ),
);

export const botCommand = Command.make("bot").pipe(
  Command.withDescription("Inspect Bot status and diagnostics."),
  Command.withSubcommands([botStatusCommand]),
);
