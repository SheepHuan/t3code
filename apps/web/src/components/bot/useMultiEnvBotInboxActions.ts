import { useAtomValue } from "@effect/atom-react";
import {
  formatBotInboxPrimaryActionLabel,
  formatBotInboxSettledActionLabel,
  formatBotInboxSubject,
  resolveBotInboxPrimaryKind,
  type BotInboxActionKind,
  type BotInboxPrimaryActionKind,
  type BotInboxPrimaryPermissions,
  type ScopedBotRouterInboxItem,
  type ScopedBotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  botLaneTargetThreadId,
  CommandId,
  type BotRouterTriageAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { queueBotHandoff } from "../../lib/botHandoff";
import { updateBotSupervision } from "../../lib/botSupervisionUpdates";
import { randomUUID } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";

const DEFAULT_MAX_SETTLED_RECEIPTS = 24;
const MULTI_ENV_ACTION_GUARD_MS = 300;

const EMPTY_PERMISSIONS_MAP_ATOM = Atom.make<
  ReadonlyMap<EnvironmentId, MultiEnvBotInboxPermissions>
>(new Map()).pipe(Atom.withLabel("web-bot:empty-multi-env-permissions"));

export interface MultiEnvBotInboxPermissions extends BotInboxPrimaryPermissions {
  readonly canDismiss: boolean;
  readonly canCreateMcm: boolean;
  readonly canSkipRelease: boolean;
  readonly canRespondToRuntimeRequest: boolean;
  readonly canManageSupervision: boolean;
}

const NO_PERMISSIONS: MultiEnvBotInboxPermissions = {
  canAct: false,
  canDismiss: false,
  canMutateWorkItem: false,
  canRefreshDelivery: false,
  canCreateMcm: false,
  canSkipRelease: false,
  canConfirmIssueCreate: false,
  canActOnTriage: false,
  canRespondToRuntimeRequest: false,
  canManageSupervision: false,
};

export interface MultiEnvBotSettledReceipt {
  readonly id: string;
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly itemId: string;
  readonly actionKind: BotInboxActionKind;
  readonly actionLabel: string;
  readonly subject: string;
  readonly targetTitle: string;
  readonly targetThreadId: ThreadId | null;
  readonly settledAt: number;
  /** Preceding stream key at settle time so the folded annotation stays in place after refresh. */
  readonly afterKey: string | null;
  /** True when the action resolves the card immediately instead of only refreshing metadata. */
  readonly suppressPending: boolean;
  /** Item timestamp at settle time so a genuinely re-opened item with the same id still surfaces. */
  readonly itemCreatedAt: string;
}

export interface MultiEnvBotPrimaryAction {
  readonly kind: BotInboxPrimaryActionKind;
  readonly label: string;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly run: () => void;
}

export type BotDecisionStreamEntry =
  | {
      readonly kind: "pending";
      readonly key: string;
      readonly scopedItem: ScopedBotRouterInboxItem;
      readonly receipt: MultiEnvBotSettledReceipt | null;
    }
  | {
      readonly kind: "settled";
      readonly key: string;
      readonly receipt: MultiEnvBotSettledReceipt;
    };

const permissionsByEnvironmentIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyMap<EnvironmentId, MultiEnvBotInboxPermissions> => {
    const map = new Map<EnvironmentId, MultiEnvBotInboxPermissions>();
    for (const environmentId of ids) {
      const sessionState = get(environmentSession.sessionStateAtom(environmentId));
      map.set(environmentId, {
        canAct: get(serverEnvironment.botWatchdogAction.permissionAtom(environmentId)),
        canDismiss: get(serverEnvironment.botRouterDismissInboxItem.permissionAtom(environmentId)),
        canMutateWorkItem: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "confirm_scope",
          }),
        ),
        canRefreshDelivery: get(
          serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
        ),
        canCreateMcm: get(serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId)),
        canSkipRelease: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "skip_release",
          }),
        ),
        canConfirmIssueCreate: get(
          serverEnvironment.botRouterConfirmIssueCreate.permissionAtom(environmentId),
        ),
        canActOnTriage: get(serverEnvironment.botRouterActOnTriage.permissionAtom(environmentId)),
        canRespondToRuntimeRequest: sessionHasScope(sessionState, AuthOrchestrationOperateScope),
        canManageSupervision: get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
      });
    }
    return map;
  }).pipe(Atom.withLabel(`web-bot:multi-env-permissions:${idsKey}`));
});

export function scopedInboxKey(environmentId: EnvironmentId, itemId: string): string {
  return `${environmentId}:${itemId}`;
}

/**
 * Merges currently pending scoped items with session-settled receipts so a signed-off decision
 * folds in place into a timestamped muted annotation both immediately and after overview refresh.
 */
export function buildDecisionStreamEntries(
  pendingItems: readonly ScopedBotRouterInboxItem[],
  settledReceipts: readonly MultiEnvBotSettledReceipt[],
  receiptsByKey: Readonly<Record<string, MultiEnvBotSettledReceipt>>,
): readonly BotDecisionStreamEntry[] {
  const pendingEntries: BotDecisionStreamEntry[] = [];
  const placedKeys = new Set<string>();

  for (const scopedItem of pendingItems) {
    const receipt = receiptsByKey[scopedItem.key];
    if (
      receipt !== undefined &&
      receipt.suppressPending &&
      receipt.itemCreatedAt === scopedItem.item.createdAt
    ) {
      pendingEntries.push({ kind: "settled", key: scopedItem.key, receipt });
      placedKeys.add(scopedItem.key);
      continue;
    }
    pendingEntries.push({
      kind: "pending",
      key: scopedItem.key,
      scopedItem,
      receipt: receipt !== undefined && !receipt.suppressPending ? receipt : null,
    });
    placedKeys.add(scopedItem.key);
  }

  // Remaining receipts belong to items already removed by server refresh; insert them in place.
  const remaining = settledReceipts
    .filter((receipt) => receipt.suppressPending && !placedKeys.has(receipt.key))
    .toReversed();

  if (remaining.length === 0) return pendingEntries;

  const entries: BotDecisionStreamEntry[] = [...pendingEntries];
  const unplaced: MultiEnvBotSettledReceipt[] = [];

  for (const receipt of remaining) {
    if (receipt.afterKey === null) {
      entries.unshift({ kind: "settled", key: receipt.key, receipt });
      placedKeys.add(receipt.key);
      continue;
    }
    const anchorIndex = entries.findIndex((entry) => entry.key === receipt.afterKey);
    if (anchorIndex >= 0) {
      entries.splice(anchorIndex + 1, 0, { kind: "settled", key: receipt.key, receipt });
      placedKeys.add(receipt.key);
    } else {
      unplaced.push(receipt);
    }
  }

  for (const receipt of unplaced) {
    entries.push({ kind: "settled", key: receipt.key, receipt });
  }

  return entries;
}

export interface UseMultiEnvBotInboxActionsOptions {
  readonly environmentIds: readonly EnvironmentId[];
  readonly activeItems: readonly ScopedBotRouterInboxItem[];
  readonly onRefreshEnvironment: (environmentId: EnvironmentId) => void;
  readonly onNavigateStart?: (() => void) | undefined;
  readonly onActionSettled?: ((receipt: MultiEnvBotSettledReceipt) => void) | undefined;
  readonly maxSettledReceipts?: number | undefined;
  readonly enableActionGuard?: boolean | undefined;
  readonly navigateOnClarify?: boolean | undefined;
  readonly resetReceiptsKey?: string | undefined;
  readonly permissionsByEnvironment?:
    | ReadonlyMap<EnvironmentId, MultiEnvBotInboxPermissions>
    | undefined;
}

/**
 * Multi-environment Bot inbox mutation hook. Every RPC and permission check is strictly scoped
 * to each `ScopedBotRouterInboxItem`'s own `environmentId`, never sharing authorization across
 * connected machines.
 */
export function useMultiEnvBotInboxActions({
  environmentIds,
  activeItems,
  onRefreshEnvironment,
  onNavigateStart,
  onActionSettled,
  maxSettledReceipts = DEFAULT_MAX_SETTLED_RECEIPTS,
  enableActionGuard = true,
  navigateOnClarify = true,
  resetReceiptsKey,
  permissionsByEnvironment: fixedPermissionsByEnvironment,
}: UseMultiEnvBotInboxActionsOptions) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const sortedUniqueIds = [...new Set(environmentIds)].toSorted();
  const livePermissionsByEnvironment = useAtomValue(
    fixedPermissionsByEnvironment !== undefined
      ? EMPTY_PERMISSIONS_MAP_ATOM
      : permissionsByEnvironmentIdsAtom(environmentIdsKey(sortedUniqueIds)),
  );

  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const dismissItem = useAtomCommand(serverEnvironment.botRouterDismissInboxItem, {
    reportFailure: false,
  });
  const dismissItems = useAtomCommand(serverEnvironment.botRouterDismissInboxItems, {
    reportFailure: false,
  });
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan, {
    reportFailure: false,
  });
  const confirmIssueCreate = useAtomCommand(serverEnvironment.botRouterConfirmIssueCreate, {
    reportFailure: false,
  });
  const actOnTriage = useAtomCommand(serverEnvironment.botRouterActOnTriage, {
    reportFailure: false,
  });
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });

  const inFlightByKey = useRef<Set<string>>(new Set());
  const inFlightGroupKeys = useRef<Set<string>>(new Set());
  const clearingAllRef = useRef(false);

  const [busyByKey, setBusyByKey] = useState<Readonly<Record<string, BotInboxActionKind>>>({});
  const [pausingKey, setPausingKey] = useState<string | null>(null);
  const [busyGroupKeys, setBusyGroupKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [clearingAllUpdates, setClearingAllUpdates] = useState(false);
  const [receiptState, setReceiptState] = useState<{
    readonly resetKey: string | undefined;
    readonly receipts: ReadonlyArray<MultiEnvBotSettledReceipt>;
  }>(() => ({ resetKey: resetReceiptsKey, receipts: [] }));
  if (receiptState.resetKey !== resetReceiptsKey) {
    setReceiptState({ resetKey: resetReceiptsKey, receipts: [] });
  }
  const settledReceipts = receiptState.resetKey === resetReceiptsKey ? receiptState.receipts : [];
  const activeKeysSignature = activeItems.map((entry) => entry.key).join("\n");
  const [guardTracker, setGuardTracker] = useState<{
    readonly signature: string;
    readonly token: number;
  }>(() => ({ signature: activeKeysSignature, token: 0 }));
  const [clearedGuardToken, setClearedGuardToken] = useState(0);

  // Trigger a 300ms guard when an item disappears externally (e.g. resolved on another device)
  // so a click aimed at the previous card cannot accidentally approve the shifted next card.
  if (enableActionGuard && guardTracker.signature !== activeKeysSignature) {
    const previousKeys = guardTracker.signature === "" ? [] : guardTracker.signature.split("\n");
    const nextKeys = new Set(activeKeysSignature === "" ? [] : activeKeysSignature.split("\n"));
    const disappeared = previousKeys.some((previousKey) => !nextKeys.has(previousKey));
    setGuardTracker({
      signature: activeKeysSignature,
      token: disappeared && nextKeys.size > 0 ? guardTracker.token + 1 : guardTracker.token,
    });
  }

  const activateActionGuard = () => {
    if (!enableActionGuard) return;
    setGuardTracker((current) => ({ ...current, token: current.token + 1 }));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expires the 300ms post-switch anti-double-click guard timer
  useEffect(() => {
    if (!enableActionGuard || guardTracker.token === 0) return;
    const activeToken = guardTracker.token;
    const timer = window.setTimeout(() => {
      setClearedGuardToken(activeToken);
    }, MULTI_ENV_ACTION_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [enableActionGuard, guardTracker.token]);

  const actionGuardActive =
    enableActionGuard && guardTracker.token > 0 && clearedGuardToken !== guardTracker.token;

  const receiptsByKey: Record<string, MultiEnvBotSettledReceipt> = {};
  for (const receipt of settledReceipts) {
    receiptsByKey[receipt.key] = receipt;
  }

  const permissionsFor = (environmentId: EnvironmentId): MultiEnvBotInboxPermissions =>
    fixedPermissionsByEnvironment?.get(environmentId) ??
    livePermissionsByEnvironment?.get?.(environmentId) ??
    NO_PERMISSIONS;

  const begin = (key: string, kind: BotInboxActionKind): boolean => {
    if (inFlightByKey.current.has(key)) return false;
    inFlightByKey.current.add(key);
    setBusyByKey((current) => ({ ...current, [key]: kind }));
    return true;
  };

  const end = (key: string) => {
    inFlightByKey.current.delete(key);
    setBusyByKey((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const recordReceipt = (
    scopedItem: ScopedBotRouterInboxItem,
    kind: BotInboxActionKind,
    suppressPending = true,
  ) => {
    const currentIndex = activeItems.findIndex((entry) => entry.key === scopedItem.key);
    const afterKey = currentIndex > 0 ? (activeItems[currentIndex - 1]?.key ?? null) : null;
    const receipt: MultiEnvBotSettledReceipt = {
      id: randomUUID(),
      key: scopedItem.key,
      environmentId: scopedItem.environmentId,
      environmentLabel: scopedItem.environmentLabel,
      itemId: scopedItem.item.id,
      actionKind: kind,
      actionLabel: formatBotInboxSettledActionLabel(kind, m),
      subject: formatBotInboxSubject(scopedItem.item),
      targetTitle: scopedItem.item.targetTitle,
      targetThreadId: scopedItem.item.targetThreadId,
      settledAt: Date.now(),
      afterKey,
      suppressPending,
      itemCreatedAt: scopedItem.item.createdAt,
    };
    setReceiptState((current) => {
      const base = current.resetKey === resetReceiptsKey ? current.receipts : [];
      const filtered = base.filter((entry) => entry.key !== receipt.key);
      return {
        resetKey: resetReceiptsKey,
        receipts: [receipt, ...filtered].slice(0, maxSettledReceipts),
      };
    });
    if (suppressPending) {
      activateActionGuard();
    }
    onActionSettled?.(receipt);
  };

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    onNavigateStart?.();
    const laneTarget = botLaneTargetThreadId(threadId);
    if (laneTarget !== null) {
      void navigate({
        to: "/bot",
        search: { env: environmentId, view: "lanes", lane: laneTarget },
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const openLane = (environmentId: EnvironmentId, laneThreadId: ThreadId) => {
    onNavigateStart?.();
    const laneTarget = botLaneTargetThreadId(laneThreadId) ?? laneThreadId;
    void navigate({
      to: "/bot",
      search: { env: environmentId, view: "lanes", lane: laneTarget },
    });
  };

  const viewRequirement = (scopedItem: ScopedBotRouterInboxItem) => {
    const delivery = scopedItem.item.delivery;
    if (delivery === undefined) return;
    onNavigateStart?.();
    void navigate({
      to: "/bot",
      search: {
        env: scopedItem.environmentId,
        view: "ledger",
        workItemId: delivery.workItemId,
        environmentId: scopedItem.environmentId,
        provider: delivery.provider,
        issueProvider: delivery.provider,
        issueId: delivery.issueId,
        issueUrl: delivery.issueUrl,
        issueProjectId: delivery.projectId,
        issueScope: delivery.repository,
      },
    });
  };

  const respondApprovalDecision = async (
    scopedItem: ScopedBotRouterInboxItem,
    decision: ProviderApprovalDecision,
    actionKind: "approve" | "decline",
  ) => {
    const perms = permissionsFor(scopedItem.environmentId);
    const approval = scopedItem.item.approval;
    const requestThreadId = scopedItem.item.requestThreadId ?? scopedItem.item.targetThreadId;
    if (
      !perms.canRespondToRuntimeRequest ||
      approval === undefined ||
      requestThreadId === null ||
      !begin(scopedItem.key, actionKind)
    ) {
      return;
    }
    const result = await respondToApproval({
      environmentId: scopedItem.environmentId,
      input: {
        threadId: requestThreadId,
        requestId: approval.requestId,
        decision,
      },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, actionKind, true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not respond to the approval`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const approve = async (
    scopedItem: ScopedBotRouterInboxItem,
    decision: ProviderApprovalDecision = "accept",
  ) => respondApprovalDecision(scopedItem, decision, "approve");

  const decline = async (scopedItem: ScopedBotRouterInboxItem) =>
    respondApprovalDecision(scopedItem, "decline", "decline");

  const answerUserInput = async (
    scopedItem: ScopedBotRouterInboxItem,
    answers: ProviderUserInputAnswers,
  ) => {
    const perms = permissionsFor(scopedItem.environmentId);
    const userInput = scopedItem.item.userInput;
    const requestThreadId = scopedItem.item.requestThreadId ?? scopedItem.item.targetThreadId;
    if (
      !perms.canRespondToRuntimeRequest ||
      userInput === undefined ||
      requestThreadId === null ||
      !begin(scopedItem.key, "answer_user_input")
    ) {
      return;
    }
    const result = await respondToUserInput({
      environmentId: scopedItem.environmentId,
      input: {
        threadId: requestThreadId,
        requestId: userInput.requestId,
        answers,
      },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "answer_user_input", true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not answer the question`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const performWatchdogAction = async (
    scopedItem: ScopedBotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (
      !perms.canAct ||
      scopedItem.item.targetThreadId === null ||
      !begin(scopedItem.key, action)
    ) {
      return;
    }
    const result = await runAction({
      environmentId: scopedItem.environmentId,
      input: {
        threadId: scopedItem.item.targetThreadId,
        action,
        ...(force ? { force: true } : {}),
      },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, action, true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Watchdog action failed`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const muteThread = async (scopedItem: ScopedBotRouterInboxItem, minutes = 60) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (
      !perms.canAct ||
      scopedItem.item.targetThreadId === null ||
      !begin(scopedItem.key, "mute_1h")
    ) {
      return;
    }
    const result = await runAction({
      environmentId: scopedItem.environmentId,
      input: {
        threadId: scopedItem.item.targetThreadId,
        action: "mute",
        durationMinutes: minutes,
      },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "mute_1h", true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not mute supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const pauseSupervision = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (
      !perms.canManageSupervision ||
      scopedItem.item.targetThreadId === null ||
      pausingKey !== null
    ) {
      return;
    }
    setPausingKey(scopedItem.key);
    const result = await updateBotSupervision(
      scopedItem.environmentId,
      scopedItem.item.targetThreadId,
      "pause",
    );
    setPausingKey(null);
    if (result === null) return;
    if (result._tag === "Success") {
      onRefreshEnvironment(scopedItem.environmentId);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Supervision paused`,
          description: gt`You can resume supervision anytime from Bot settings or the Watching panel.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not pause supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const dismiss = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (!perms.canDismiss || !begin(scopedItem.key, "dismiss")) return;
    const result = await dismissItem({
      environmentId: scopedItem.environmentId,
      input: { itemId: scopedItem.item.id },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      if (result.value.ok) recordReceipt(scopedItem, "dismiss", true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const dismissGroup = async (scopedGroup: ScopedBotRouterUpdateGroup) => {
    const perms = permissionsFor(scopedGroup.environmentId);
    if (
      !perms.canDismiss ||
      scopedGroup.group.itemIds.length === 0 ||
      inFlightGroupKeys.current.has(scopedGroup.key)
    ) {
      return;
    }
    inFlightGroupKeys.current.add(scopedGroup.key);
    setBusyGroupKeys((current) => new Set([...current, scopedGroup.key]));
    const result = await dismissItems({
      environmentId: scopedGroup.environmentId,
      input: { itemIds: [...scopedGroup.group.itemIds] },
    });
    inFlightGroupKeys.current.delete(scopedGroup.key);
    setBusyGroupKeys((current) => {
      const next = new Set(current);
      next.delete(scopedGroup.key);
      return next;
    });
    if (result._tag === "Success") {
      const dismissedSet = new Set(result.value.dismissedIds);
      const dismissedItem = scopedGroup.group.items.find((entry) => dismissedSet.has(entry.id));
      if (dismissedItem !== undefined) {
        const receipt: MultiEnvBotSettledReceipt = {
          id: randomUUID(),
          key: scopedInboxKey(scopedGroup.environmentId, dismissedItem.id),
          environmentId: scopedGroup.environmentId,
          environmentLabel: scopedGroup.environmentLabel,
          itemId: dismissedItem.id,
          actionKind: "dismiss",
          actionLabel: formatBotInboxSettledActionLabel("dismiss", m),
          subject: formatBotInboxSubject(dismissedItem),
          targetTitle: dismissedItem.targetTitle,
          targetThreadId: dismissedItem.targetThreadId,
          settledAt: Date.now(),
          afterKey: null,
          suppressPending: false,
          itemCreatedAt: dismissedItem.createdAt,
        };
        setReceiptState((current) => {
          const base = current.resetKey === resetReceiptsKey ? current.receipts : [];
          const filtered = base.filter((entry) => entry.key !== receipt.key);
          return {
            resetKey: resetReceiptsKey,
            receipts: [receipt, ...filtered].slice(0, maxSettledReceipts),
          };
        });
      }
      if ((result.value.failedIds?.length ?? 0) > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not dismiss all items`,
            description: gt`Some items could not be dismissed. Try again.`,
          }),
        );
      }
      onRefreshEnvironment(scopedGroup.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const dismissAllUpdates = async (scopedGroups: readonly ScopedBotRouterUpdateGroup[]) => {
    const groupsByEnv = new Map<EnvironmentId, ScopedBotRouterUpdateGroup[]>();
    for (const group of scopedGroups) {
      if (!permissionsFor(group.environmentId).canDismiss || group.group.itemIds.length === 0) {
        continue;
      }
      const existing = groupsByEnv.get(group.environmentId);
      if (existing !== undefined) existing.push(group);
      else groupsByEnv.set(group.environmentId, [group]);
    }
    if (groupsByEnv.size === 0 || clearingAllRef.current) return;
    clearingAllRef.current = true;
    setClearingAllUpdates(true);
    let partialFailure = false;
    let firstErrorMessage: string | null = null;
    const newReceipts: MultiEnvBotSettledReceipt[] = [];
    for (const [envId, envGroups] of groupsByEnv) {
      const allIds = envGroups.flatMap((entry) => entry.group.itemIds);
      const result = await dismissItems({
        environmentId: envId,
        input: { itemIds: allIds },
      });
      if (result._tag === "Success") {
        const dismissedSet = new Set(result.value.dismissedIds);
        for (const scopedGroup of envGroups) {
          const dismissedItem = scopedGroup.group.items.find((entry) => dismissedSet.has(entry.id));
          if (dismissedItem !== undefined) {
            newReceipts.push({
              id: randomUUID(),
              key: scopedInboxKey(scopedGroup.environmentId, dismissedItem.id),
              environmentId: scopedGroup.environmentId,
              environmentLabel: scopedGroup.environmentLabel,
              itemId: dismissedItem.id,
              actionKind: "dismiss",
              actionLabel: formatBotInboxSettledActionLabel("dismiss", m),
              subject: formatBotInboxSubject(dismissedItem),
              targetTitle: dismissedItem.targetTitle,
              targetThreadId: dismissedItem.targetThreadId,
              settledAt: Date.now(),
              afterKey: null,
              suppressPending: false,
              itemCreatedAt: dismissedItem.createdAt,
            });
          }
        }
        if ((result.value.failedIds?.length ?? 0) > 0) partialFailure = true;
        onRefreshEnvironment(envId);
      } else if (!isAtomCommandInterrupted(result) && firstErrorMessage === null) {
        firstErrorMessage =
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`;
      }
    }
    clearingAllRef.current = false;
    setClearingAllUpdates(false);
    if (newReceipts.length > 0) {
      setReceiptState((current) => {
        let next = current.resetKey === resetReceiptsKey ? [...current.receipts] : [];
        for (const receipt of newReceipts) {
          next = [receipt, ...next.filter((entry) => entry.key !== receipt.key)];
        }
        return {
          resetKey: resetReceiptsKey,
          receipts: next.slice(0, maxSettledReceipts),
        };
      });
    }
    if (partialFailure) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss all items`,
          description: gt`Some items could not be dismissed. Try again.`,
        }),
      );
    } else if (firstErrorMessage !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: firstErrorMessage,
        }),
      );
    }
  };

  const confirmScope = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    const delivery = scopedItem.item.delivery;
    if (
      !perms.canMutateWorkItem ||
      delivery === undefined ||
      !begin(scopedItem.key, "confirm_scope")
    ) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId: scopedItem.environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
        id: delivery.workItemId,
        expectedVersion: delivery.workItemVersion,
        scopeRevision: delivery.scopeRevision,
      },
    });
    if (result._tag === "Success") {
      if (perms.canRefreshDelivery) {
        const refreshResult = await refreshDelivery({
          environmentId: scopedItem.environmentId,
          input: { id: delivery.workItemId },
        });
        end(scopedItem.key);
        onRefreshEnvironment(scopedItem.environmentId);
        if (refreshResult._tag !== "Success") {
          if (!isAtomCommandInterrupted(refreshResult)) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Delivery scope confirmed, but refreshing delivery status failed.`,
                description:
                  thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
              }),
            );
          }
          return;
        }
        recordReceipt(scopedItem, "confirm_scope", true);
        return;
      }
      end(scopedItem.key);
      recordReceipt(scopedItem, "confirm_scope", true);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    end(scopedItem.key);
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not confirm the delivery scope`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const refreshDeliveryStatus = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    const delivery = scopedItem.item.delivery;
    if (
      !perms.canRefreshDelivery ||
      delivery === undefined ||
      !begin(scopedItem.key, "refresh_delivery")
    ) {
      return;
    }
    const result = await refreshDelivery({
      environmentId: scopedItem.environmentId,
      input: { id: delivery.workItemId },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "refresh_delivery", false);
      onRefreshEnvironment(scopedItem.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh delivery`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const createMcm = async (scopedItem: ScopedBotRouterInboxItem) => {
    const delivery = scopedItem.item.delivery;
    if (delivery === undefined) return;
    if (delivery.activeMcmThreadId !== undefined) {
      openThread(scopedItem.environmentId, delivery.activeMcmThreadId);
      return;
    }
    const perms = permissionsFor(scopedItem.environmentId);
    if (!perms.canCreateMcm || !begin(scopedItem.key, "create_mcm")) return;
    const result = await createMcmPlan({
      environmentId: scopedItem.environmentId,
      input: { id: delivery.workItemId },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "create_mcm", false);
      onRefreshEnvironment(scopedItem.environmentId);
      openThread(scopedItem.environmentId, result.value.threadId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the MCM plan`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const skipRelease = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    const delivery = scopedItem.item.delivery;
    if (
      !perms.canSkipRelease ||
      !perms.canRefreshDelivery ||
      delivery === undefined ||
      !begin(scopedItem.key, "skip_release")
    ) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId: scopedItem.environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(randomUUID()),
        id: delivery.workItemId,
        expectedVersion: delivery.workItemVersion,
        scopeRevision: delivery.scopeRevision,
      },
    });
    if (result._tag !== "Success") {
      end(scopedItem.key);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not skip release`,
            description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
          }),
        );
      }
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId: scopedItem.environmentId,
      input: { id: delivery.workItemId },
    });
    end(scopedItem.key);
    onRefreshEnvironment(scopedItem.environmentId);
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        viewRequirement(scopedItem);
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: gt`Choose the completed ONES state`,
            description: gt`Release was skipped. Select a completed state to finish this delivery.`,
          }),
        );
        return;
      }
      recordReceipt(scopedItem, "skip_release", true);
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh delivery`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const confirmCreate = async (scopedItem: ScopedBotRouterInboxItem) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (!perms.canConfirmIssueCreate || !begin(scopedItem.key, "confirm_create")) return;
    const result = await confirmIssueCreate({
      environmentId: scopedItem.environmentId,
      input: { itemId: scopedItem.item.id },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      onRefreshEnvironment(scopedItem.environmentId);
      if (result.value.ok === false) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create the issue`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      recordReceipt(scopedItem, "confirm_create", true);
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: issueUrl === null ? gt`Issue creation started` : gt`Issue created`,
          description:
            issueUrl === null
              ? (message ?? gt`The issue creation session was started.`)
              : message !== null && message.trim() !== ""
                ? `${message}\n${issueUrl}`
                : issueUrl,
        }),
      );
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) openThread(scopedItem.environmentId, openedThreadId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the issue`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const runTriageAction = async (
    scopedItem: ScopedBotRouterInboxItem,
    action: BotRouterTriageAction,
    options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
  ) => {
    const perms = permissionsFor(scopedItem.environmentId);
    if (!perms.canActOnTriage || !begin(scopedItem.key, action)) return;
    const result = await actOnTriage({
      environmentId: scopedItem.environmentId,
      input: {
        itemId: scopedItem.item.id,
        action,
        ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
        ...(options?.threadId === undefined ? {} : { threadId: options.threadId }),
      },
    });
    end(scopedItem.key);
    if (result._tag === "Success") {
      onRefreshEnvironment(scopedItem.environmentId);
      if (result.value.ok === false) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not handle the issue proposal`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      if (action === "start_lane") {
        recordReceipt(scopedItem, "start_lane", true);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Thread started`,
            description: result.value.message ?? gt`The thread is now supervised by the Bot.`,
          }),
        );
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) openThread(scopedItem.environmentId, openedThreadId);
        return;
      }
      if (action === "continue_thread") {
        recordReceipt(scopedItem, "continue_thread", true);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Sent to existing thread`,
            description: gt`The issue was sent to the existing thread.`,
          }),
        );
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) openThread(scopedItem.environmentId, openedThreadId);
        return;
      }
      if (action === "clarify") {
        recordReceipt(scopedItem, "clarify", true);
        const prompt = result.value.clarificationPrompt;
        if (prompt !== null && prompt.trim() !== "") {
          queueBotHandoff(scopedItem.environmentId, prompt);
          if (navigateOnClarify) {
            onNavigateStart?.();
            void navigate({
              to: "/bot",
              search: { env: scopedItem.environmentId, view: "router" },
            });
          }
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: gt`Clarification added to the Bot prompt`,
              description: gt`Review it in the Bot thread before sending.`,
            }),
          );
        }
        return;
      }
      if (action === "add_todo") {
        recordReceipt(scopedItem, "add_todo", true);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Added to the Todo list`,
            description: gt`Saved to the Delivery ledger Todo list.`,
          }),
        );
        return;
      }
      recordReceipt(scopedItem, "ignore", true);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Issue ignored`,
          description: gt`It will not be proposed again.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not handle the issue proposal`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const resolvePrimaryAction = (
    scopedItem: ScopedBotRouterInboxItem,
    options?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
  ): MultiEnvBotPrimaryAction | null => {
    const perms = permissionsFor(scopedItem.environmentId);
    const kind = resolveBotInboxPrimaryKind(
      scopedItem.item,
      perms,
      options?.selectedProjectId === undefined
        ? undefined
        : { selectedProjectId: options.selectedProjectId },
    );
    if (kind === null) return null;
    const activeKind = busyByKey[scopedItem.key];
    const run = () => {
      switch (kind) {
        case "approve":
          void approve(scopedItem);
          return;
        case "reset_circuit":
          void performWatchdogAction(scopedItem, "reset_circuit");
          return;
        case "recover_now":
          void performWatchdogAction(scopedItem, "recover_now", true);
          return;
        case "confirm_scope":
          void confirmScope(scopedItem);
          return;
        case "create_mcm":
          void createMcm(scopedItem);
          return;
        case "refresh_delivery":
          void refreshDeliveryStatus(scopedItem);
          return;
        case "confirm_create":
          void confirmCreate(scopedItem);
          return;
        case "continue_thread":
          void runTriageAction(
            scopedItem,
            "continue_thread",
            scopedItem.item.triage?.matchedThread !== undefined
              ? { threadId: scopedItem.item.triage.matchedThread.threadId }
              : undefined,
          );
          return;
        case "start_lane":
          void runTriageAction(
            scopedItem,
            "start_lane",
            options?.projectId !== undefined ? { projectId: options.projectId } : undefined,
          );
          return;
        case "clarify":
        case "add_todo":
        case "ignore":
          void runTriageAction(scopedItem, kind);
          return;
      }
    };
    return {
      kind,
      label: formatBotInboxPrimaryActionLabel(kind, scopedItem.item, m),
      busy: activeKind === kind,
      disabled: activeKind !== undefined || actionGuardActive,
      run,
    };
  };

  return {
    busyByKey,
    pausingKey,
    busyGroupKeys,
    clearingAllUpdates,
    receiptsByKey,
    settledReceipts,
    actionGuardActive,
    guardOnItemSwitch: activateActionGuard,
    permissionsFor,
    approve,
    decline,
    answerUserInput,
    performWatchdogAction,
    muteThread,
    pauseSupervision,
    dismiss,
    dismissGroup,
    dismissAllUpdates,
    confirmScope,
    refreshDeliveryStatus,
    confirmCreate,
    createMcm,
    skipRelease,
    runTriageAction,
    viewRequirement,
    openThread,
    openLane,
    resolvePrimaryAction,
  };
}

export type MultiEnvBotInboxActions = ReturnType<typeof useMultiEnvBotInboxActions>;
