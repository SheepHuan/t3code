import type { ScopedBotRouterInboxItem } from "@t3tools/client-runtime/bot-inbox";
import { EnvironmentId, ThreadId, type BotRouterInboxItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDecisionStreamEntries,
  scopedInboxKey,
  type MultiEnvBotSettledReceipt,
} from "./useMultiEnvBotInboxActions";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");

function makeScopedItem(
  environmentId: EnvironmentId,
  environmentLabel: string,
  id: string,
  createdAt = "2026-12-27T01:00:00.000Z",
): ScopedBotRouterInboxItem {
  const item: BotRouterInboxItem = {
    id,
    kind: "approval",
    targetThreadId: THREAD_1,
    targetTitle: `Task ${id}`,
    laneThreadId: null,
    summary: `Summary for ${id}`,
    detail: null,
    requestId: null,
    createdAt,
    resolvedAt: null,
  };
  return {
    key: scopedInboxKey(environmentId, id),
    environmentId,
    environmentLabel,
    item,
  };
}

function makeReceipt(
  scoped: ScopedBotRouterInboxItem,
  overrides?: Partial<MultiEnvBotSettledReceipt>,
): MultiEnvBotSettledReceipt {
  return {
    id: `receipt-${scoped.key}`,
    key: scoped.key,
    environmentId: scoped.environmentId,
    environmentLabel: scoped.environmentLabel,
    itemId: scoped.item.id,
    actionKind: "approve",
    actionLabel: "Allowed",
    subject: scoped.item.targetTitle,
    targetTitle: scoped.item.targetTitle,
    targetThreadId: scoped.item.targetThreadId,
    settledAt: 1_700_000_000_000,
    afterKey: null,
    suppressPending: true,
    itemCreatedAt: scoped.item.createdAt,
    ...overrides,
  };
}

describe("buildDecisionStreamEntries", () => {
  it("folds a settled item in place before and after server refresh drops it", () => {
    const itemA = makeScopedItem(ENV_A, "Mac Studio", "item-1");
    const itemB = makeScopedItem(ENV_A, "Mac Studio", "item-2");
    const itemC = makeScopedItem(ENV_B, "Linux GPU", "item-3");
    const receiptB = makeReceipt(itemB, { afterKey: itemA.key });

    // Immediately after RPC success while itemB is still in the pending list.
    const beforeRefresh = buildDecisionStreamEntries([itemA, itemB, itemC], [receiptB], {
      [receiptB.key]: receiptB,
    });
    expect(beforeRefresh.map((entry) => `${entry.kind}:${entry.key}`)).toEqual([
      `pending:${itemA.key}`,
      `settled:${itemB.key}`,
      `pending:${itemC.key}`,
    ]);

    // After overview refresh removes itemB, its folded receipt stays between itemA and itemC.
    const afterRefresh = buildDecisionStreamEntries([itemA, itemC], [receiptB], {
      [receiptB.key]: receiptB,
    });
    expect(afterRefresh.map((entry) => `${entry.kind}:${entry.key}`)).toEqual([
      `pending:${itemA.key}`,
      `settled:${itemB.key}`,
      `pending:${itemC.key}`,
    ]);
  });

  it("keeps non-suppressing receipts attached to pending cards and isolates colliding item ids across machines", () => {
    const itemA = makeScopedItem(ENV_A, "Mac Studio", "same-id");
    const itemB = makeScopedItem(ENV_B, "Linux GPU", "same-id");
    const refreshReceiptA = makeReceipt(itemA, {
      actionKind: "refresh_delivery",
      actionLabel: "Refreshed delivery",
      suppressPending: false,
    });
    const settledB = makeReceipt(itemB, { afterKey: itemA.key, suppressPending: true });

    const entries = buildDecisionStreamEntries([itemA, itemB], [settledB, refreshReceiptA], {
      [refreshReceiptA.key]: refreshReceiptA,
      [settledB.key]: settledB,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: "pending",
      key: itemA.key,
      receipt: refreshReceiptA,
    });
    expect(entries[1]).toMatchObject({
      kind: "settled",
      key: itemB.key,
      receipt: settledB,
    });
  });

  it("re-surfaces an item when a newer pending occurrence arrives with a later createdAt", () => {
    const oldItem = makeScopedItem(ENV_A, "Mac Studio", "item-1", "2026-12-27T01:00:00.000Z");
    const newerItem = makeScopedItem(ENV_A, "Mac Studio", "item-1", "2026-12-27T02:00:00.000Z");
    const oldReceipt = makeReceipt(oldItem);

    const entries = buildDecisionStreamEntries([newerItem], [oldReceipt], {
      [oldReceipt.key]: oldReceipt,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("pending");
  });
});
