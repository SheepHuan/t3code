import { parseBotMemoryEntries } from "@t3tools/client-runtime/bot-inbox";
import type { BotMemoryItem, EnvironmentId } from "@t3tools/contracts";

export {
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  parseLaneContract,
  rankWatchdogTargets,
  watchdogHealthRank,
  watchdogTone,
  withBotTarget,
  type LaneContractSummary,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
export { rankBotRouterInboxItems as rankInboxItems } from "@t3tools/client-runtime/bot-inbox";

export interface BotMemoryPreviewEntry {
  readonly key: string;
  readonly number: number;
  readonly text: string;
  readonly scopeLabel?: string | undefined;
}

/**
 * Formats `#714` structured scoped memories into numbered preview entries with scope badges,
 * falling back to cleaned Markdown parsing on older servers without `botMemoryList`.
 */
export function deriveBotMemoryPreviewEntries(input: {
  readonly structuredItems: ReadonlyArray<
    Pick<BotMemoryItem, "id" | "summary" | "scopeKind" | "scopeKey">
  > | null;
  readonly markdownContent: string;
  readonly maxEntries: number;
  readonly formatScopeLabel: (item: Pick<BotMemoryItem, "scopeKind" | "scopeKey">) => string;
}): ReadonlyArray<BotMemoryPreviewEntry> {
  if (input.structuredItems !== null) {
    return input.structuredItems.slice(0, input.maxEntries).map((item, offset) => ({
      key: item.id,
      number: offset + 1,
      text: item.summary,
      scopeLabel: input.formatScopeLabel(item),
    }));
  }
  const memoryEntries = parseBotMemoryEntries(input.markdownContent);
  const entryCounts = new Map<string, number>();
  return memoryEntries.slice(0, input.maxEntries).map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
}

/**
 * Keeps the Daily Brief bottom handoff target picker responsive even when a top machine filter is
 * active: selecting another machine updates the handoff target and syncs the active machine filter.
 */
export function applyBotBriefHandoffSelection(input: {
  readonly activeFilterEnvId: EnvironmentId | null;
  readonly selectedHandoffEnvId: EnvironmentId;
}): {
  readonly nextFilterEnvId: EnvironmentId | null;
  readonly nextHandoffEnvId: EnvironmentId;
} {
  return {
    nextFilterEnvId: input.activeFilterEnvId !== null ? input.selectedHandoffEnvId : null,
    nextHandoffEnvId: input.selectedHandoffEnvId,
  };
}
