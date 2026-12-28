import { parseBotMemoryEntries } from "@t3tools/client-runtime/bot-inbox";
import type { BotMemoryItem, EnvironmentId } from "@t3tools/contracts";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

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

export function formatBotAmbientMicroBriefSummary(
  input: {
    readonly runningCount: number;
    readonly pendingCount: number;
    readonly botName: string;
  },
  resolve: MessageResolver = mSource,
): string {
  const { runningCount, pendingCount, botName } = input;
  if (pendingCount > 0) {
    if (runningCount > 0) {
      return resolve(
        msg`${plural(
          { runningCount },
          {
            one: part`${{ runningCount }} active`,
            other: part`${{ runningCount }} active`,
          },
        )} · ${plural(
          { pendingCount },
          {
            one: part`${{ pendingCount }} waiting for your call`,
            other: part`${{ pendingCount }} waiting for your call`,
          },
        )}`,
      );
    }
    return resolve(
      msg`${plural(
        { count: pendingCount },
        {
          one: part`${{ count: pendingCount }} decision waiting for your call`,
          other: part`${{ count: pendingCount }} decisions waiting for your call`,
        },
      )}`,
    );
  }
  if (runningCount > 0) {
    return resolve(
      msg`All clear · ${plural(
        { count: runningCount },
        {
          one: part`${{ count: runningCount }} supervised thread running`,
          other: part`${{ count: runningCount }} supervised threads running`,
        },
      )}`,
    );
  }
  return resolve(msg`All clear · ${{ name: botName }} is standing by`);
}

export function formatBotBriefMastheadLead(
  input: {
    readonly runningCount: number;
    readonly pendingCount: number;
    readonly settledSessionCount: number;
    readonly botName: string;
  },
  resolve: MessageResolver = mSource,
): string {
  const { runningCount, pendingCount, settledSessionCount, botName } = input;
  if (pendingCount > 0 && runningCount > 0) {
    return resolve(
      msg`Moving ${plural(
        { runningCount },
        {
          one: part`${{ runningCount }} thread`,
          other: part`${{ runningCount }} threads`,
        },
      )} forward, with ${plural(
        { pendingCount },
        {
          one: part`${{ pendingCount }} decision`,
          other: part`${{ pendingCount }} decisions`,
        },
      )} waiting for your sign-off.`,
    );
  }
  if (pendingCount > 0) {
    return resolve(
      msg`${plural(
        { count: pendingCount },
        {
          one: part`${{ count: pendingCount }} decision waiting for your sign-off.`,
          other: part`${{ count: pendingCount }} decisions waiting for your sign-off.`,
        },
      )}`,
    );
  }
  if (settledSessionCount > 0 && runningCount > 0) {
    return resolve(
      msg`All decisions cleared. ${plural(
        { count: runningCount },
        {
          one: part`${{ count: runningCount }} thread`,
          other: part`${{ count: runningCount }} threads`,
        },
      )} moving quietly in the background.`,
    );
  }
  if (runningCount > 0) {
    return resolve(
      msg`Nothing needs your call. ${plural(
        { count: runningCount },
        {
          one: part`${{ count: runningCount }} thread`,
          other: part`${{ count: runningCount }} threads`,
        },
      )} moving quietly in the background.`,
    );
  }
  if (settledSessionCount > 0) {
    return resolve(msg`All decisions cleared. ${{ name: botName }} is standing by.`);
  }
  return resolve(msg`Everything is quiet. ${{ name: botName }} is standing by.`);
}
