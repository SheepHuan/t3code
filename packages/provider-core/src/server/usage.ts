import type {
  ProviderInstanceId,
  ServerSettings,
  UsageProviderKind,
  UsageReadError,
  UsageSource,
  UsageTokenTotals,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export type UsageSpeed = "standard" | "fast" | "ultrafast";

export interface UsageRecord {
  readonly provider: UsageProviderKind;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string;
  readonly sessionId: string;
  readonly totals: UsageTokenTotals;
  /** The part of `totals.cacheCreationTokens` written with a 1-hour TTL. */
  readonly cacheCreation1hTokens?: number;
  readonly reportedCostUsd: number | null;
  readonly speed: UsageSpeed;
  /** Number of underlying model requests summed into a turn summary when > 1. */
  readonly modelCalls?: number;
  readonly unresolvedServiceTierTurnId?: string;
  readonly dedupeKey: string | null;
}

export const EMPTY_TOTALS: UsageTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

export function totalTokens(totals: UsageTokenTotals): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export type SelectedFields = { readonly [key: string]: true | SelectedFields };

export interface TranscriptUsageFormat<State> {
  readonly selectFields: SelectedFields;
  /** ASCII markers must match every relevant line, including state-only updates. */
  readonly usageMarkers: readonly [string, ...string[]];
  parseLine(line: string, state: State): readonly UsageRecord[];
  parseProjected(projected: unknown, state: State): readonly UsageRecord[];
  /** Timestamps of malformed or inconsistent usage records, including skipped records. */
  readMalformedRecords?(state: State): readonly number[];
  /**
   * Present for formats whose records depend on earlier lines. The state at a
   * resume point is persisted in the scan cache through `schema`, so a grown
   * file resumes with it. Absent means every line stands alone.
   */
  readonly state?: {
    readonly initial: () => State;
    readonly schema: Schema.Codec<State, unknown>;
  };
  /** Enable cross-file deduplication when session records can appear in multiple files. */
  readonly sharedSessionsAcrossFiles?: true;
}

export interface ProviderUsageInstance<Config> {
  readonly instanceId: ProviderInstanceId;
  /** Undefined for invalid stored config; config-independent readers should still read history. */
  readonly config: Config | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly configured: boolean;
}

export interface ProviderUsageScan {
  readonly dir: string;
  readonly volumeId?: string;
  readonly hostId?: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files:
    | readonly { readonly path: string; readonly records: readonly UsageRecord[] }[]
    | null;
  readonly refreshing?: true;
}

export interface ProviderUsageScanInput<Config> {
  readonly instances: ReadonlyArray<ProviderUsageInstance<Config>>;
  readonly settings: ServerSettings;
  readonly windowStartMs: number;
  readonly retentionCutoffMs: number;
  readonly awaitRefresh: boolean;
  /** Answer from loaded cache without walking disk or querying databases when available. */
  readonly fromMemory?: boolean;
  /** Reuse a completed scan covering `windowStartMs` if finished within this many milliseconds. */
  readonly maxStaleMs?: number;
  /** Server state directory where scan readers may persist their own incremental caches. */
  readonly stateDir?: string;
}

interface ProviderUsageRateModel {
  /**
   * The rate-table name for a model ID this provider records with a separate `rateModel`, so
   * usage mapped onto that ID prices like the provider's own records of it.
   */
  readonly rateModel?: (model: string) => string;
}

export type ProviderUsageReader<Config, R> =
  | (ProviderUsageRateModel & {
      readonly kind: "transcripts";
      readonly provider: UsageProviderKind;
      readonly format: TranscriptUsageFormat<unknown>;
      readonly resolveServiceTiers?: (
        records: readonly UsageRecord[],
      ) => Effect.Effect<ReadonlyMap<UsageRecord, UsageSpeed>, never, R>;
      /** A `refreshing` entry is not scanned; it reports its source as still being located. */
      readonly directories: (
        instance: ProviderUsageInstance<Config>,
        options: { readonly awaitRefresh: boolean },
      ) => Effect.Effect<
        ReadonlyArray<{
          readonly dir: string;
          /** Transcript roots sharing the source identity in `dir`; the first is required. Defaults to `[dir]`. */
          readonly transcriptDirs?: readonly string[];
          readonly fileName?: string;
          readonly refreshing?: true;
        }>,
        never,
        R
      >;
    })
  | (ProviderUsageRateModel & {
      readonly kind: "scan";
      readonly provider: UsageProviderKind;
      /** Fails only when the whole usage read cannot go on; an unreadable source is a status. */
      readonly scan: (
        input: ProviderUsageScanInput<Config>,
      ) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError, R>;
      /** Flushes any debounced disk cache associated with this scan reader. */
      readonly awaitPersisted?: (stateDir: string) => Effect.Effect<void, never, R>;
    });

export interface TurnGenerationMetrics {
  readonly generationDurationMs: number;
  readonly generationOutputTokens: number;
}

export interface LiveTurnGenerationMetrics {
  readonly turnGenerationDurationMs: number;
  readonly turnGenerationOutputTokens: number;
}

/**
 * Tracks active model output-streaming duration across the steps of a single turn.
 *
 * Each step starts on its first streamed output chunk (excluding TTFT) and ends at
 * its latest output chunk or pre-tool stream boundary (excluding tool execution).
 * Failed, aborted, or retried attempts are discarded via `resetGenerationStep`.
 */
export interface StepGenerationTracker {
  stepStartMs: number | undefined;
  stepEndMs: number | undefined;
  stepClosed: boolean;
  /** Duration accumulated from closed bursts within the current unbilled step/turn. */
  pendingDurationMs: number;
  completedDurationMs: number;
  completedOutputTokens: number;
  /** True when a step ran without any measurable active streaming duration (> 0 ms). */
  hasUnmeasuredStep: boolean;
}

export function createStepGenerationTracker(): StepGenerationTracker {
  return {
    stepStartMs: undefined,
    stepEndMs: undefined,
    stepClosed: false,
    pendingDurationMs: 0,
    completedDurationMs: 0,
    completedOutputTokens: 0,
    hasUnmeasuredStep: false,
  };
}

function finiteMillis(timestampMs: number): number | undefined {
  return Number.isFinite(timestampMs) ? timestampMs : undefined;
}

/** Clears the in-progress step window without touching already committed steps. */
export function resetGenerationStep(tracker: StepGenerationTracker): void {
  tracker.stepStartMs = undefined;
  tracker.stepEndMs = undefined;
  tracker.stepClosed = false;
  tracker.pendingDurationMs = 0;
}

/** Records active model output (e.g. text/reasoning/tool-input delta) in the open step. */
export function recordGenerationOutput(tracker: StepGenerationTracker, timestampMs: number): void {
  const ts = finiteMillis(timestampMs);
  if (ts === undefined || tracker.stepClosed) return;
  if (tracker.stepStartMs === undefined) {
    tracker.stepStartMs = ts;
    tracker.stepEndMs = ts;
    return;
  }
  if (tracker.stepEndMs === undefined || ts > tracker.stepEndMs) {
    tracker.stepEndMs = ts;
  }
}

/** Extends an already started step (e.g. block end or stream completion) without starting one. */
export function extendGenerationStep(tracker: StepGenerationTracker, timestampMs: number): void {
  const ts = finiteMillis(timestampMs);
  if (ts === undefined || tracker.stepClosed || tracker.stepStartMs === undefined) return;
  if (tracker.stepEndMs === undefined || ts > tracker.stepEndMs) {
    tracker.stepEndMs = ts;
  }
}

/** Closes the open step window at `timestampMs` (e.g. before tool execution begins). */
export function closeGenerationStep(tracker: StepGenerationTracker, timestampMs: number): number {
  const ts = finiteMillis(timestampMs);
  if (!tracker.stepClosed && tracker.stepStartMs !== undefined) {
    if (ts !== undefined && (tracker.stepEndMs === undefined || ts > tracker.stepEndMs)) {
      tracker.stepEndMs = ts;
    }
    const burstMs =
      tracker.stepEndMs !== undefined && tracker.stepEndMs > tracker.stepStartMs
        ? Math.round(tracker.stepEndMs - tracker.stepStartMs)
        : 0;
    tracker.pendingDurationMs += burstMs;
  }
  tracker.stepStartMs = undefined;
  tracker.stepEndMs = undefined;
  tracker.stepClosed = true;
  return tracker.pendingDurationMs;
}

/** Reopens burst capture after a closed pre-tool burst when no per-step usage event separates bursts. */
export function reopenGenerationBurst(tracker: StepGenerationTracker): void {
  tracker.stepStartMs = undefined;
  tracker.stepEndMs = undefined;
  tracker.stepClosed = false;
}

/** Commits the current step's measured streaming duration paired with its output token count. */
export function commitGenerationStep(
  tracker: StepGenerationTracker,
  outputTokens: number,
  endTimestampMs?: number,
): void {
  const durationMs =
    endTimestampMs === undefined
      ? closeGenerationStep(tracker, tracker.stepEndMs ?? Number.NaN)
      : closeGenerationStep(tracker, endTimestampMs);
  const tokens = Number.isFinite(outputTokens) && outputTokens > 0 ? Math.trunc(outputTokens) : 0;
  if (durationMs > 0 && tokens > 0) {
    tracker.completedDurationMs += durationMs;
    tracker.completedOutputTokens += tokens;
  } else if (tokens > 0) {
    tracker.hasUnmeasuredStep = true;
  }
  resetGenerationStep(tracker);
}

/**
 * Commits accumulated unbilled bursts against a turn-level output token total (for providers
 * that report billed output tokens only at turn end, not per model call).
 */
export function commitUnpairedGenerationTurn(
  tracker: StepGenerationTracker,
  turnOutputTokens: number,
  endTimestampMs?: number,
): void {
  const durationMs =
    endTimestampMs === undefined
      ? closeGenerationStep(tracker, tracker.stepEndMs ?? Number.NaN)
      : closeGenerationStep(tracker, endTimestampMs);
  const tokens =
    Number.isFinite(turnOutputTokens) && turnOutputTokens > 0 ? Math.trunc(turnOutputTokens) : 0;
  if (durationMs > 0 && tokens > 0 && !tracker.hasUnmeasuredStep) {
    tracker.completedDurationMs += durationMs;
    tracker.completedOutputTokens += tokens;
  }
  tracker.hasUnmeasuredStep = false;
  resetGenerationStep(tracker);
}

export function readTurnGenerationMetrics(
  tracker: StepGenerationTracker,
): TurnGenerationMetrics | undefined {
  if (tracker.completedDurationMs <= 0 || tracker.completedOutputTokens <= 0) {
    return undefined;
  }
  return {
    generationDurationMs: tracker.completedDurationMs,
    generationOutputTokens: tracker.completedOutputTokens,
  };
}

export function readLiveTurnGenerationMetrics(
  tracker: StepGenerationTracker,
): LiveTurnGenerationMetrics | undefined {
  if (tracker.completedDurationMs <= 0 || tracker.completedOutputTokens <= 0) {
    return undefined;
  }
  return {
    turnGenerationDurationMs: tracker.completedDurationMs,
    turnGenerationOutputTokens: tracker.completedOutputTokens,
  };
}
