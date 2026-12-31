import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  type BotDiagnosticsInboxItem,
  type BotDiagnosticsLaneItem,
  type BotDiagnosticsSummary,
  type BotDiagnosticsWatchdogTarget,
  BotLaneAttentionReason,
  BotRouterInboxItemKind,
  BotWatchdogCircuitState,
  BotWatchdogFaultKind,
  BotWatchdogHealthStatus,
  BotWatchdogTargetKind,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const MAX_INBOX_ITEMS = 20;
const MAX_UNHEALTHY_TARGETS = 20;
const MAX_LANE_ITEMS = 20;

const decodeBotWatchdogFaultKind = Schema.decodeUnknownOption(BotWatchdogFaultKind);
const decodeBotLaneAttentionReason = Schema.decodeUnknownOption(BotLaneAttentionReason);

const PersistedWatchdogTarget = Schema.Struct({
  threadId: ThreadId,
  targetKind: BotWatchdogTargetKind,
  healthStatus: BotWatchdogHealthStatus,
  circuitState: BotWatchdogCircuitState,
  faultKind: Schema.optionalKey(Schema.NullOr(BotWatchdogFaultKind)),
  recoveryCount: Schema.optionalKey(NonNegativeInt),
  nextRetryAtMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  mutedUntilMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  confirmationReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastRecoveredAtMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
type PersistedWatchdogTarget = typeof PersistedWatchdogTarget.Type;

const PersistedWatchdogState = Schema.Struct({
  targets: Schema.Array(PersistedWatchdogTarget),
});

const PersistedInboxEntry = Schema.Struct({
  id: Schema.String,
  kind: BotRouterInboxItemKind,
  targetThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  laneThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  createdAtMs: Schema.Number,
  resolvedAtMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  watchdog: Schema.optionalKey(Schema.Unknown),
  laneAttention: Schema.optionalKey(Schema.Unknown),
});

const PersistedInboxState = Schema.Struct({
  entries: Schema.Array(PersistedInboxEntry),
});

const PersistedSettingsBotFields = Schema.Struct({
  botEnabled: Schema.optionalKey(Schema.Boolean),
  botThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  botGlobalSupervision: Schema.optionalKey(Schema.Boolean),
  botAutoRemediate: Schema.optionalKey(Schema.Boolean),
  botWatchedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  botExcludedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
});

const decodeWatchdogState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedWatchdogState),
);
const decodeInboxState = Schema.decodeUnknownOption(Schema.fromJsonString(PersistedInboxState));
const decodeSettingsBotFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedSettingsBotFields),
);

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

function isoFromMillis(ms: number | null | undefined): IsoDateTime | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return Option.match(DateTime.make(ms), {
    onNone: () => null,
    onSome: (date) => IsoDateTime.make(DateTime.formatIso(date)),
  });
}

function parseIsoOrNull(value: string | null | undefined): IsoDateTime | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "-") return null;
  return Number.isNaN(Date.parse(trimmed)) ? null : IsoDateTime.make(trimmed);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface EffectivePersistedWatchdogTarget {
  readonly row: PersistedWatchdogTarget;
  readonly healthStatus: BotWatchdogHealthStatus;
  readonly muted: boolean;
  readonly mutedUntilMs: number | null;
}

/** Mirrors `BotWatchdogService.targetStateFromPersisted` so expired mutes never read as muted. */
function resolvePersistedWatchdogTarget(
  row: PersistedWatchdogTarget,
  nowMs: number,
): EffectivePersistedWatchdogTarget {
  const rawMutedUntilMs = row.mutedUntilMs ?? null;
  const mutedUntilMs =
    rawMutedUntilMs !== null && Number.isFinite(rawMutedUntilMs) && rawMutedUntilMs > nowMs
      ? rawMutedUntilMs
      : null;
  const healthStatus: BotWatchdogHealthStatus =
    mutedUntilMs !== null
      ? "muted"
      : row.healthStatus === "muted"
        ? row.circuitState === "open"
          ? "circuit_open"
          : "healthy"
        : row.healthStatus;
  return { row, healthStatus, muted: mutedUntilMs !== null, mutedUntilMs };
}

function sanitizeLocalWatchdogTarget(
  effective: EffectivePersistedWatchdogTarget,
): BotDiagnosticsWatchdogTarget {
  const { row } = effective;
  return {
    threadId: row.threadId,
    targetKind: row.targetKind,
    healthStatus: effective.healthStatus,
    circuitState: row.circuitState,
    faultKind: row.faultKind ?? null,
    recoveryCount: row.recoveryCount ?? 0,
    maxRecoveryAttempts: null,
    tier2Status: null,
    muted: effective.muted,
    hasConfirmationReason:
      row.confirmationReason !== undefined &&
      row.confirmationReason !== null &&
      row.confirmationReason.trim().length > 0,
    nextRetryAt: isoFromMillis(row.nextRetryAtMs),
    mutedUntil: isoFromMillis(effective.mutedUntilMs),
    lastCheckedAt: null,
    lastRecoveredAt: isoFromMillis(row.lastRecoveredAtMs),
  };
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

interface ParsedLaneHeader {
  readonly targetThreadId: ThreadId;
  readonly laneThreadId: ThreadId | null;
  readonly targetStatus: string | null;
  readonly updatedAt: string | null;
}

/** Reads only the header bullets; Goal, Constraints, Progress and Watchdog sections are ignored. */
function parseLaneHeader(content: string): ParsedLaneHeader | null {
  const header: Record<string, string> = {};
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    if (/^##\s/.test(rawLine)) break;
    const bullet = /^-\s*([^:]+):\s*(.*)$/.exec(rawLine);
    if (bullet !== null) {
      header[bullet[1]!.trim()] = bullet[2]!.trim();
    }
  }
  const targetThreadId = header["Thread ID"]?.trim() ?? "";
  if (targetThreadId.length === 0) return null;
  const rawLaneThreadId = header["Lane Thread ID"]?.trim() ?? "";
  const laneThreadId =
    rawLaneThreadId.length > 0 && rawLaneThreadId !== "-" ? ThreadId.make(rawLaneThreadId) : null;
  // `- Status:` is the target thread status; the lane itself has no persisted status here.
  const rawStatus = header["Status"]?.trim() ?? "";
  const targetStatus = rawStatus.length > 0 && rawStatus !== "-" ? rawStatus : null;
  return {
    targetThreadId: ThreadId.make(targetThreadId),
    laneThreadId,
    targetStatus,
    updatedAt: header["Updated At"] ?? "",
  };
}

const readTextOrNull = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;
  const contents = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
  return contents;
});

const readMtimeIso = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null) return null;
  const mtime = Option.getOrNull(stat.mtime);
  return mtime === null ? null : IsoDateTime.make(mtime.toISOString());
});

/**
 * Read-only local diagnostics: parses persisted Bot files without opening SQLite,
 * writing anything, or taking any lock.
 */
export const readLocalBotDiagnostics = Effect.fn("Bot.readLocalDiagnostics")(function* (input: {
  readonly baseDir: string;
  readonly settingsPath: string;
  readonly server: BotDiagnosticsSummary["server"];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);

  const settingsRaw = yield* readTextOrNull(input.settingsPath);
  const decodedSettings =
    settingsRaw === null ? Option.none() : decodeSettingsBotFields(settingsRaw);
  const settings = Option.getOrUndefined(decodedSettings);
  // A present but undecodable settings file fails closed, matching ServerSettings.
  const settingsCorrupt = settingsRaw !== null && Option.isNone(decodedSettings);
  const botSettings = {
    botEnabled: settings?.botEnabled ?? !settingsCorrupt,
    botThreadId: settings?.botThreadId ?? null,
    botGlobalSupervision: settings?.botGlobalSupervision ?? false,
    botAutoRemediate: settings?.botAutoRemediate ?? true,
    botWatchedThreadIds: settings?.botWatchedThreadIds ?? [],
    botExcludedThreadIds: settings?.botExcludedThreadIds ?? [],
  };

  const scratchBotDir = path.join(input.baseDir, "scratch", "bot");
  const fallbackBotDir = path.join(input.baseDir, "bot");
  const workspaceDir = (yield* fs.exists(scratchBotDir).pipe(Effect.orElseSucceed(() => false)))
    ? scratchBotDir
    : fallbackBotDir;

  const memoryExists = yield* fs
    .exists(path.join(workspaceDir, "MEMORY.md"))
    .pipe(Effect.orElseSucceed(() => false));

  let watchdog: BotDiagnosticsSummary["watchdog"] = null;
  const watchdogPath = path.join(workspaceDir, "watchdog-state.json");
  const watchdogRaw = yield* readTextOrNull(watchdogPath);
  if (watchdogRaw !== null) {
    const decoded = Option.getOrNull(decodeWatchdogState(watchdogRaw));
    // A corrupt state file is unavailable diagnostics, never healthy zero counts.
    if (decoded !== null) {
      const rows = decoded.targets;
      const botTargetRow = rows.find((row) => row.targetKind === "bot_router");
      const targetRows = rows
        .filter((row) => row.targetKind !== "bot_router")
        .map((row) => resolvePersistedWatchdogTarget(row, nowMs));
      const healthCounts: Record<string, number> = {};
      for (const target of targetRows) incrementCount(healthCounts, target.healthStatus);
      const unhealthyTargets = targetRows
        .filter(
          (target) =>
            target.healthStatus !== "healthy" || target.row.circuitState === "open" || target.muted,
        )
        .slice(0, MAX_UNHEALTHY_TARGETS)
        .map(sanitizeLocalWatchdogTarget);
      watchdog = {
        enabled: botSettings.botEnabled,
        tier1IntervalSeconds: null,
        tier2Enabled: null,
        updatedAt: yield* readMtimeIso(watchdogPath),
        botTarget:
          botTargetRow === undefined
            ? null
            : sanitizeLocalWatchdogTarget(resolvePersistedWatchdogTarget(botTargetRow, nowMs)),
        targetCount: targetRows.length,
        healthCounts,
        openCircuitCount: targetRows.filter((target) => target.row.circuitState === "open").length,
        mutedCount: targetRows.filter((target) => target.muted).length,
        unhealthyTargets,
        recentLogCount: 0,
        recentLogActionCounts: {},
      };
    }
  }

  let inbox: BotDiagnosticsSummary["inbox"] = null;
  const inboxPath = path.join(workspaceDir, "router-inbox-state.json");
  const inboxRaw = yield* readTextOrNull(inboxPath);
  if (inboxRaw !== null) {
    const decoded = Option.getOrNull(decodeInboxState(inboxRaw));
    if (decoded !== null) {
      const entries = decoded.entries;
      const byKind: Record<string, number> = {};
      const unresolved: Array<BotDiagnosticsInboxItem> = [];
      let resolvedCount = 0;
      for (const entry of entries) {
        if (entry.resolvedAtMs !== undefined && entry.resolvedAtMs !== null) {
          resolvedCount += 1;
          continue;
        }
        incrementCount(byKind, entry.kind);
        const watchdogPayload = recordOf(entry.watchdog);
        const laneAttentionPayload = recordOf(entry.laneAttention);
        const rawFaultKind = watchdogPayload?.faultKind;
        const rawAttentionReason = laneAttentionPayload?.reason;
        unresolved.push({
          id: entry.id,
          kind: entry.kind,
          targetThreadId: entry.targetThreadId ?? null,
          laneThreadId: entry.laneThreadId ?? null,
          createdAt: isoFromMillis(entry.createdAtMs) ?? IsoDateTime.make(EPOCH_ISO),
          watchdogFaultKind:
            typeof rawFaultKind === "string"
              ? Option.getOrNull(decodeBotWatchdogFaultKind(rawFaultKind))
              : null,
          laneAttentionReason:
            typeof rawAttentionReason === "string"
              ? Option.getOrNull(decodeBotLaneAttentionReason(rawAttentionReason))
              : null,
        });
      }
      unresolved.sort(
        (left, right) =>
          BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] - BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind],
      );
      inbox = {
        unresolvedCount: entries.length - resolvedCount,
        resolvedCount,
        byKind,
        items: unresolved.slice(0, MAX_INBOX_ITEMS),
      };
    }
  }

  let lanes: BotDiagnosticsSummary["lanes"] = null;
  const lanesDir = path.join(workspaceDir, "lanes");
  const lanesDirExists = yield* fs.exists(lanesDir).pipe(Effect.orElseSucceed(() => false));
  if (lanesDirExists) {
    const fileNames = (yield* fs.readDirectory(lanesDir).pipe(Effect.orElseSucceed(() => [])))
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .toSorted();
    const byLaneStatus: Record<string, number> = {};
    const items: Array<BotDiagnosticsLaneItem> = [];
    let activeLaneCount = 0;
    let failedLaneCount = 0;
    let parsedLaneCount = 0;
    for (const fileName of fileNames) {
      const contents = yield* fs
        .readFileString(path.join(lanesDir, fileName))
        .pipe(Effect.orElseSucceed(() => null));
      if (contents === null) continue;
      const header = parseLaneHeader(contents);
      if (header === null) continue;
      parsedLaneCount += 1;
      // A lane file only records the target thread and its status; lane lifecycle lives online.
      const laneStatus = null;
      incrementCount(byLaneStatus, "unknown");
      if (header.targetStatus === "failed") failedLaneCount += 1;
      if (items.length >= MAX_LANE_ITEMS) continue;
      items.push({
        targetThreadId: header.targetThreadId,
        laneThreadId: header.laneThreadId,
        laneExists: header.laneThreadId !== null,
        laneStatus,
        targetStatus: header.targetStatus,
        bypassedEventCount: 0,
        escalatedEventCount: 0,
        lastEventAt: parseIsoOrNull(header.updatedAt),
      });
    }
    lanes = {
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: 0,
      totalEscalatedEventCount: 0,
      totalLaneCount: parsedLaneCount,
      activeLaneCount,
      failedLaneCount,
      byLaneStatus,
      items,
    };
  }

  const generatedAt = IsoDateTime.make(DateTime.formatIso(now));

  return {
    source: "local-files" as const,
    generatedAt,
    server: input.server,
    bot: {
      enabled: botSettings.botEnabled,
      configured: botSettings.botThreadId !== null,
      botThreadId: botSettings.botThreadId,
      globalSupervision: botSettings.botGlobalSupervision,
      autoRemediate: botSettings.botAutoRemediate,
      watchedThreadCount: botSettings.botWatchedThreadIds.length,
      excludedThreadCount: botSettings.botExcludedThreadIds.length,
      supervisedThreadCount: 0,
      supervisedStatusCounts: {},
      pendingApprovalCount: 0,
      pendingUserInputCount: 0,
      watchedPullRequestCount: 0,
      openDeliveryBlockerCount: 0,
      deliveryBlockerReasonCounts: {},
      openTodoCount: 0,
      memory: {
        exists: memoryExists,
        totalActive: null,
        pinnedCount: null,
      },
    },
    watchdog,
    inbox,
    lanes,
  };
});
