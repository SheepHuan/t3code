import { useAtomValue } from "@effect/atom-react";
import {
  partitionBotRouterInboxItems,
  resolveBotHeaderBadgeState,
  visibleSettledReceipts,
  type BotInboxActionKind,
  type BotInboxPrimaryActionKind,
  type BotRouterUpdateGroup,
  type ScopedBotRouterInboxItem,
} from "@t3tools/client-runtime/bot-inbox";
import {
  AuthOrchestrationOperateScope,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotRouterTriageAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { rankInboxItems } from "./botSuperAgent.logic";
import { scopedInboxKey, useMultiEnvBotInboxActions } from "./useMultiEnvBotInboxActions";

/** One in-place confirmation left in the stream after a decision is taken. */
export interface BotSettledReceipt {
  readonly id: string;
  readonly itemId: string;
  readonly actionLabel: string;
  readonly subject: string;
  readonly settledAt: number;
}

export interface BotPrimaryInboxAction {
  readonly kind: BotInboxPrimaryActionKind;
  readonly label: string;
  /** Spins only when this exact primary action is the one running. */
  readonly busy: boolean;
  /** Disables every button on the card while any action on that card is running. */
  readonly disabled: boolean;
  readonly run: () => void;
}

const MAX_SETTLED_RECEIPTS = 20;

/**
 * Single-environment Bot Router inbox hook delegating all mutations, toasts, and receipt
 * tracking to `useMultiEnvBotInboxActions`.
 */
export function useBotInboxActions({
  environmentId,
  overview,
  onRefresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRouterOverviewSnapshot | null | undefined;
  readonly onRefresh: () => void;
}) {
  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const canDismiss = useAtomValue(
    serverEnvironment.botRouterDismissInboxItem.permissionAtom(environmentId),
  );
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const canConfirmIssueCreate = useAtomValue(
    serverEnvironment.botRouterConfirmIssueCreate.permissionAtom(environmentId),
  );
  const canActOnTriage = useAtomValue(
    serverEnvironment.botRouterActOnTriage.permissionAtom(environmentId),
  );
  const canRespondToRuntimeRequest = useEnvironmentScope(
    environmentId,
    AuthOrchestrationOperateScope,
  );

  const permissions = {
    canAct,
    canDismiss,
    canMutateWorkItem,
    canRefreshDelivery,
    canCreateMcm,
    canSkipRelease,
    canConfirmIssueCreate,
    canActOnTriage,
    canRespondToRuntimeRequest,
  };

  const items = Array.isArray(overview?.inboxItems) ? rankInboxItems(overview.inboxItems) : [];
  const buckets = partitionBotRouterInboxItems(items);
  const badge = resolveBotHeaderBadgeState(buckets);

  const scopeItem = (item: BotRouterInboxItem): ScopedBotRouterInboxItem => ({
    key: scopedInboxKey(environmentId, item.id),
    environmentId,
    environmentLabel: "",
    item,
  });
  const scopedItems = items.map(scopeItem);

  const multi = useMultiEnvBotInboxActions({
    environmentIds: [environmentId],
    activeItems: scopedItems,
    onRefreshEnvironment: onRefresh,
    maxSettledReceipts: MAX_SETTLED_RECEIPTS,
    enableActionGuard: false,
    navigateOnClarify: false,
    resetReceiptsKey: environmentId,
    permissionsByEnvironment: new Map([
      [environmentId, { ...permissions, canManageSupervision: false }],
    ]),
  });

  const activeItemIds = new Set(items.map((item) => item.id));
  const settledReceipts: ReadonlyArray<BotSettledReceipt> = visibleSettledReceipts(
    multi.settledReceipts.filter((receipt) => receipt.environmentId === environmentId),
    activeItemIds,
  );

  const keyPrefix = `${environmentId}:`;
  const busyByItemId: Record<string, BotInboxActionKind> = {};
  for (const [key, kind] of Object.entries(multi.busyByKey)) {
    if (key.startsWith(keyPrefix)) {
      busyByItemId[key.slice(keyPrefix.length)] = kind;
    }
  }

  const lanes = Array.isArray(overview?.lanes) ? overview.lanes : [];
  const existingLaneIds = new Set(
    lanes.filter((lane) => lane.laneExists).map((lane) => String(lane.laneThreadId)),
  );

  return {
    items,
    buckets,
    badge,
    lanes,
    existingLaneIds,
    settledReceipts,
    busyByItemId,
    busyGroupKeys: multi.busyGroupKeys,
    clearingAllUpdates: multi.clearingAllUpdates,
    permissions,
    performWatchdogAction: (
      item: BotRouterInboxItem,
      action: "recover_now" | "reset_circuit",
      force = false,
    ) => multi.performWatchdogAction(scopeItem(item), action, force),
    approve: (item: BotRouterInboxItem, decision: ProviderApprovalDecision = "accept") =>
      multi.approve(scopeItem(item), decision),
    decline: (item: BotRouterInboxItem) => multi.decline(scopeItem(item)),
    answerUserInput: (item: BotRouterInboxItem, answers: ProviderUserInputAnswers) =>
      multi.answerUserInput(scopeItem(item), answers),
    muteThread: (item: BotRouterInboxItem, minutes = 60) =>
      multi.muteThread(scopeItem(item), minutes),
    dismiss: (item: BotRouterInboxItem) => multi.dismiss(scopeItem(item)),
    dismissGroup: (group: BotRouterUpdateGroup) =>
      multi.dismissGroup({ key: group.key, environmentId, environmentLabel: "", group }),
    dismissAllUpdates: () =>
      multi.dismissAllUpdates(
        buckets.updates.map((group) => ({
          key: group.key,
          environmentId,
          environmentLabel: "",
          group,
        })),
      ),
    confirmScope: (item: BotRouterInboxItem) => multi.confirmScope(scopeItem(item)),
    refreshDeliveryStatus: (item: BotRouterInboxItem) =>
      multi.refreshDeliveryStatus(scopeItem(item)),
    confirmCreate: (item: BotRouterInboxItem) => multi.confirmCreate(scopeItem(item)),
    createMcm: (item: BotRouterInboxItem) => multi.createMcm(scopeItem(item)),
    skipRelease: (item: BotRouterInboxItem) => multi.skipRelease(scopeItem(item)),
    runTriageAction: (
      item: BotRouterInboxItem,
      action: BotRouterTriageAction,
      options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
    ) => multi.runTriageAction(scopeItem(item), action, options),
    viewRequirement: (item: BotRouterInboxItem) => multi.viewRequirement(scopeItem(item)),
    openThread: (threadId: ThreadId) => multi.openThread(environmentId, threadId),
    resolvePrimaryAction: (
      item: BotRouterInboxItem,
      options?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
    ): BotPrimaryInboxAction | null => multi.resolvePrimaryAction(scopeItem(item), options),
  };
}

export type BotInboxActions = ReturnType<typeof useBotInboxActions>;
