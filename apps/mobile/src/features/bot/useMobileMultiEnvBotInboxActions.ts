import { useAtomValue } from "@effect/atom-react";
import {
  formatBotInboxPrimaryActionLabel,
  formatBotInboxSettledActionLabel,
  formatBotInboxSubject,
  resolveBotInboxPrimaryKind,
  upsertSettledReceipt,
  visibleSettledReceipts,
  type BotInboxActionKind,
  type BotInboxPrimaryPermissions,
  type BotRouterUpdateGroup,
  type ScopedBotRouterInboxItem,
  type ScopedBotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotRouterTriageAction,
  type EnvironmentId,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useActiveBotTargets, useAllConnectedBotOverviews } from "../../state/bot";
import { useQuietThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import {
  deriveMobileMultiEnvInbox,
  type DerivedMobileMultiEnvInbox,
  type MobileMultiEnvFallbackEnvironment,
} from "./bot.logic";
import { updateMobileBotSupervision } from "./botSupervisionUpdates";

export {
  deriveMobileMultiEnvInbox,
  type DerivedMobileMultiEnvInbox,
  type MobileMultiEnvFallbackEnvironment,
};
import type {
  MobileBotPrimaryInboxAction,
  MobileBotSettledReceipt,
} from "./useMobileBotInboxActions";

const MAX_SETTLED_RECEIPTS = 24;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface MobileMultiEnvBotInboxPermissions extends BotInboxPrimaryPermissions {
  readonly canDismiss: boolean;
  readonly canCreateMcm: boolean;
  readonly canSkipRelease: boolean;
  readonly canRespondToRuntimeRequest: boolean;
  readonly canManageSupervision: boolean;
}

const NO_PERMISSIONS: MobileMultiEnvBotInboxPermissions = {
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

export interface MobileMultiEnvBotSettledReceipt extends MobileBotSettledReceipt {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

/** Narrow card-action surface accepted by `BotInboxCard` for both single- and multi-env hooks. */
export interface MobileBotInboxCardActions {
  readonly existingLaneIds: ReadonlySet<string>;
  readonly busyByItemId: Readonly<Record<string, BotInboxActionKind>>;
  readonly permissions:
    | MobileMultiEnvBotInboxPermissions
    | Omit<MobileMultiEnvBotInboxPermissions, "canManageSupervision">;
  readonly performWatchdogAction: (
    item: BotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force?: boolean,
  ) => Promise<void> | void;
  readonly approve: (
    item: BotRouterInboxItem,
    decision?: ProviderApprovalDecision,
  ) => Promise<void>;
  readonly decline: (item: BotRouterInboxItem) => Promise<void>;
  readonly answerUserInput: (
    item: BotRouterInboxItem,
    answers: ProviderUserInputAnswers,
  ) => Promise<void>;
  readonly muteThread: (item: BotRouterInboxItem, minutes?: number) => Promise<void>;
  readonly pauseSupervision?: ((item: BotRouterInboxItem) => Promise<void>) | undefined;
  readonly dismiss: (item: BotRouterInboxItem) => Promise<void>;
  readonly confirmScope: (item: BotRouterInboxItem) => Promise<void>;
  readonly refreshDeliveryStatus: (item: BotRouterInboxItem) => Promise<void>;
  readonly confirmCreate: (item: BotRouterInboxItem) => Promise<void>;
  readonly createMcm: (item: BotRouterInboxItem) => Promise<void>;
  readonly skipRelease: (item: BotRouterInboxItem) => Promise<void>;
  readonly runTriageAction: (
    item: BotRouterInboxItem,
    action: BotRouterTriageAction,
    options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
  ) => Promise<void>;
  readonly resolvePrimaryAction: (
    item: BotRouterInboxItem,
    options?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
  ) => MobileBotPrimaryInboxAction | null;
}

function readPermissionAtom(atom: Atom.Atom<boolean> | undefined): boolean {
  if (atom === undefined) return false;
  return Boolean(appAtomRegistry.get(atom));
}

function readMultiEnvPermissionsSnapshot(
  environmentId: EnvironmentId,
  fallbackAllow: boolean,
): MobileMultiEnvBotInboxPermissions {
  const canRespond =
    typeof readEnvironmentScope === "function"
      ? readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      : fallbackAllow;
  if (fallbackAllow) {
    return {
      canAct: true,
      canDismiss: true,
      canMutateWorkItem: true,
      canRefreshDelivery: true,
      canCreateMcm: true,
      canSkipRelease: true,
      canConfirmIssueCreate: true,
      canActOnTriage: true,
      canRespondToRuntimeRequest: canRespond,
      canManageSupervision: true,
    };
  }
  return {
    canAct: readPermissionAtom(serverEnvironment.botWatchdogAction?.permissionAtom(environmentId)),
    canDismiss: readPermissionAtom(
      serverEnvironment.botRouterDismissInboxItem?.permissionAtom(environmentId),
    ),
    canMutateWorkItem: readPermissionAtom(
      serverEnvironment.mutateWorkItem?.permissionAtom(environmentId, { type: "confirm_scope" }),
    ),
    canRefreshDelivery: readPermissionAtom(
      serverEnvironment.refreshWorkItemDelivery?.permissionAtom(environmentId),
    ),
    canCreateMcm: readPermissionAtom(
      serverEnvironment.createWorkItemMcmPlan?.permissionAtom(environmentId),
    ),
    canSkipRelease: readPermissionAtom(
      serverEnvironment.mutateWorkItem?.permissionAtom(environmentId, { type: "skip_release" }),
    ),
    canConfirmIssueCreate: readPermissionAtom(
      serverEnvironment.botRouterConfirmIssueCreate?.permissionAtom(environmentId),
    ),
    canActOnTriage: readPermissionAtom(
      serverEnvironment.botRouterActOnTriage?.permissionAtom(environmentId),
    ),
    canRespondToRuntimeRequest: canRespond,
    canManageSupervision: readPermissionAtom(
      serverEnvironment.updateSettings?.permissionAtom(environmentId),
    ),
  };
}

const multiEnvPermissionsByIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyMap<EnvironmentId, MobileMultiEnvBotInboxPermissions> => {
    const map = new Map<EnvironmentId, MobileMultiEnvBotInboxPermissions>();
    for (const environmentId of ids) {
      const canRespond =
        environmentSession?.sessionStateAtom !== undefined && typeof sessionHasScope === "function"
          ? sessionHasScope(
              get(environmentSession.sessionStateAtom(environmentId)),
              AuthOrchestrationOperateScope,
            )
          : readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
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
        canRespondToRuntimeRequest: canRespond,
        canManageSupervision: get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
      });
    }
    return map;
  }).pipe(Atom.withLabel(`mobile-bot:multi-env-permissions:${idsKey}`));
});

function buildSettledReceipt(
  scopedItem: ScopedBotRouterInboxItem,
  kind: BotInboxActionKind,
  resolve: ReturnType<typeof useMessages>,
): MobileMultiEnvBotSettledReceipt {
  return {
    id: uuidv4(),
    key: scopedItem.key,
    environmentId: scopedItem.environmentId,
    environmentLabel: scopedItem.environmentLabel,
    itemId: scopedItem.key,
    actionLabel: formatBotInboxSettledActionLabel(kind, resolve),
    subject: formatBotInboxSubject(scopedItem.item),
    settledAt: Date.now(),
  };
}

export interface UseMobileMultiEnvBotInboxActionsOptions {
  readonly fallbackEnvironment?: MobileMultiEnvFallbackEnvironment | null;
  readonly overviewOverrides?: ReadonlyMap<
    EnvironmentId,
    BotRouterOverviewSnapshot | null | undefined
  >;
  readonly filterEnvironmentId?: EnvironmentId | null;
  readonly onRefreshEnvironment?: (environmentId: EnvironmentId) => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly currentThreadId?: ThreadId | null;
  readonly currentEnvironmentId?: EnvironmentId | null;
}

/**
 * Multi-machine Bot inbox mutation hook. Aggregates connected Bot overviews via
 * `aggregateMultiEnvBotInbox()` and routes every mutation and permission check strictly to each
 * item's owning `environmentId`.
 */
export function useMobileMultiEnvBotInboxActions(options: UseMobileMultiEnvBotInboxActionsOptions) {
  const gt = useGT();
  const m = useMessages();

  const targets = useActiveBotTargets();
  const overviewsByEnv = useAllConnectedBotOverviews();
  const threadShells = useQuietThreadShells();

  const derived = deriveMobileMultiEnvInbox({
    targets,
    overviewsByEnv,
    overviewOverrides: options.overviewOverrides,
    fallbackEnvironment: options.fallbackEnvironment,
    threadShells,
    filterEnvironmentId: options.filterEnvironmentId,
  });

  const sortedEnvIdsKey = [...new Set(derived.environmentIds)].sort().join("\n");
  const permissionsValue: unknown = useAtomValue(multiEnvPermissionsByIdsAtom(sortedEnvIdsKey));
  const permissionsMap =
    permissionsValue instanceof Map
      ? (permissionsValue as ReadonlyMap<EnvironmentId, MobileMultiEnvBotInboxPermissions>)
      : null;
  const fallbackAllowPermissions = permissionsMap === null && permissionsValue === true;

  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const respondApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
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

  const inFlightByKey = useRef<Set<string>>(new Set());
  const inFlightGroups = useRef<Set<string>>(new Set());
  const clearingAllRef = useRef(false);
  const [busyByKey, setBusyByKey] = useState<Readonly<Record<string, BotInboxActionKind>>>({});
  const [busyGroupKeys, setBusyGroupKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [clearingAllUpdates, setClearingAllUpdates] = useState(false);
  const [rawReceipts, setRawReceipts] = useState<ReadonlyArray<MobileMultiEnvBotSettledReceipt>>(
    [],
  );

  const permissionsFor = (environmentId: EnvironmentId): MobileMultiEnvBotInboxPermissions => {
    if (permissionsMap !== null) {
      return permissionsMap.get(environmentId) ?? NO_PERMISSIONS;
    }
    return readMultiEnvPermissionsSnapshot(environmentId, fallbackAllowPermissions);
  };

  const canOperateOn = (environmentId: EnvironmentId): boolean => {
    const perms = permissionsFor(environmentId);
    if (!perms.canRespondToRuntimeRequest) return false;
    if (permissionsMap !== null && typeof readEnvironmentScope === "function") {
      return readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    }
    return true;
  };

  const refreshEnvironment = (environmentId: EnvironmentId) => {
    if (options.onRefreshEnvironment !== undefined) {
      options.onRefreshEnvironment(environmentId);
      return;
    }
    const atom = serverEnvironment.botRouterOverview({ environmentId, input: {} });
    if (Atom.isAtom(atom)) appAtomRegistry.refresh(atom);
  };

  const refreshAll = () => {
    for (const environmentId of derived.environmentIds) {
      refreshEnvironment(environmentId);
    }
  };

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

  const recordReceipt = (scopedItem: ScopedBotRouterInboxItem, kind: BotInboxActionKind) => {
    const receipt = buildSettledReceipt(scopedItem, kind, m);
    setRawReceipts((current) => upsertSettledReceipt(current, receipt, MAX_SETTLED_RECEIPTS));
  };

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const runWatchdogAction = async (
    scopedItem: ScopedBotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    const { environmentId, item, key } = scopedItem;
    if (
      !permissionsFor(environmentId).canAct ||
      item.targetThreadId === null ||
      !begin(key, action)
    )
      return;
    const result = await runAction({
      environmentId,
      input: {
        threadId: item.targetThreadId,
        action,
        ...(force ? { force: true } : {}),
      },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, action);
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Watchdog action failed`, squashAtomCommandFailure(result));
    }
  };

  const performWatchdogAction = (
    scopedItem: ScopedBotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    if (action === "recover_now" && !force) {
      Dialog.confirm({
        title: gt`Recover this thread now?`,
        message: gt`Recovery restarts the agent run for ${{ title: scopedItem.item.targetTitle }}.`,
        cancelText: gt`Cancel`,
        confirmText: gt`Recover now`,
        onConfirm: () => {
          void runWatchdogAction(scopedItem, action, true);
        },
      });
      return;
    }
    return runWatchdogAction(scopedItem, action, force);
  };

  const approve = async (
    scopedItem: ScopedBotRouterInboxItem,
    decision: ProviderApprovalDecision = "accept",
  ) => {
    const { environmentId, item, key } = scopedItem;
    const approval = item.approval;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      approval === undefined ||
      approval.responseCapability !== "live" ||
      requestThreadId === null ||
      !canOperateOn(environmentId)
    ) {
      return;
    }
    const kind: BotInboxActionKind = decision === "decline" ? "decline" : "approve";
    if (!begin(key, kind)) return;
    const result = await respondApproval({
      environmentId,
      input: {
        threadId: requestThreadId,
        requestId: approval.requestId,
        decision,
      },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, kind);
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(
        kind === "decline" ? gt`Could not decline the request` : gt`Could not allow the request`,
        squashAtomCommandFailure(result),
      );
    }
  };

  const decline = async (scopedItem: ScopedBotRouterInboxItem) => approve(scopedItem, "decline");

  const answerUserInput = async (
    scopedItem: ScopedBotRouterInboxItem,
    answers: ProviderUserInputAnswers,
  ) => {
    const { environmentId, item, key } = scopedItem;
    const userInput = item.userInput;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    if (
      userInput === undefined ||
      userInput.responseCapability === "not_resumable" ||
      requestThreadId === null ||
      !canOperateOn(environmentId) ||
      !begin(key, "answer_user_input")
    ) {
      return;
    }
    const result = await respondUserInput({
      environmentId,
      input: {
        threadId: requestThreadId,
        requestId: userInput.requestId,
        answers,
      },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "answer_user_input");
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not answer the question`, squashAtomCommandFailure(result));
    }
  };

  const muteThread = async (scopedItem: ScopedBotRouterInboxItem, minutes = 60) => {
    const { environmentId, item, key } = scopedItem;
    if (
      !permissionsFor(environmentId).canAct ||
      item.targetThreadId === null ||
      !begin(key, "mute_1h")
    ) {
      return;
    }
    const result = await runAction({
      environmentId,
      input: {
        threadId: item.targetThreadId,
        action: "mute",
        durationMinutes: minutes,
      },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "mute_1h");
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not mute the thread`, squashAtomCommandFailure(result));
    }
  };

  const pauseSupervision = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    if (
      !permissionsFor(environmentId).canManageSupervision ||
      item.targetThreadId === null ||
      !begin(key, "dismiss")
    ) {
      return;
    }
    const result = await updateMobileBotSupervision(environmentId, item.targetThreadId, "pause");
    end(key);
    if (result === null) return;
    if (result._tag === "Success") {
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not update supervision`, squashAtomCommandFailure(result));
    }
  };

  const dismiss = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    if (!permissionsFor(environmentId).canDismiss || !begin(key, "dismiss")) return;
    const result = await dismissItem({ environmentId, input: { itemId: item.id } });
    end(key);
    if (result._tag === "Success") {
      if (result.value.ok) recordReceipt(scopedItem, "dismiss");
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
    }
  };

  const dismissGroup = async (scopedGroup: ScopedBotRouterUpdateGroup) => {
    const { environmentId, environmentLabel, group, key } = scopedGroup;
    if (
      !permissionsFor(environmentId).canDismiss ||
      group.itemIds.length === 0 ||
      inFlightGroups.current.has(key)
    ) {
      return;
    }
    inFlightGroups.current.add(key);
    setBusyGroupKeys((current) => new Set([...current, key]));
    const result = await dismissItems({
      environmentId,
      input: { itemIds: [...group.itemIds] },
    });
    inFlightGroups.current.delete(key);
    setBusyGroupKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Success") {
      const dismissedSet = new Set(result.value.dismissedIds);
      const dismissedItem = group.items.find((entry) => dismissedSet.has(entry.id));
      if (dismissedItem !== undefined) {
        recordReceipt(
          {
            key: `${environmentId}:${dismissedItem.id}`,
            environmentId,
            environmentLabel,
            item: dismissedItem,
          },
          "dismiss",
        );
      }
      if ((result.value.failedIds?.length ?? 0) > 0) {
        Dialog.alert(
          gt`Could not dismiss all items`,
          gt`Some items could not be dismissed. Try again.`,
        );
      }
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
    }
  };

  const dismissAllUpdates = async () => {
    if (clearingAllRef.current || derived.updates.length === 0) return;
    const groupsByEnv = new Map<EnvironmentId, ScopedBotRouterUpdateGroup[]>();
    for (const entry of derived.updates) {
      if (!permissionsFor(entry.environmentId).canDismiss) continue;
      const list = groupsByEnv.get(entry.environmentId) ?? [];
      list.push(entry);
      groupsByEnv.set(entry.environmentId, list);
    }
    if (groupsByEnv.size === 0) return;

    clearingAllRef.current = true;
    setClearingAllUpdates(true);
    let anyPartialFailure = false;
    let firstError: unknown = null;

    for (const [environmentId, envGroups] of groupsByEnv) {
      const itemIds = envGroups.flatMap((entry) => entry.group.itemIds);
      if (itemIds.length === 0) continue;
      const result = await dismissItems({ environmentId, input: { itemIds } });
      if (result._tag === "Success") {
        const dismissedSet = new Set(result.value.dismissedIds);
        for (const entry of envGroups) {
          const dismissedItem = entry.group.items.find((item) => dismissedSet.has(item.id));
          if (dismissedItem !== undefined) {
            recordReceipt(
              {
                key: `${environmentId}:${dismissedItem.id}`,
                environmentId,
                environmentLabel: entry.environmentLabel,
                item: dismissedItem,
              },
              "dismiss",
            );
          }
        }
        if ((result.value.failedIds?.length ?? 0) > 0) anyPartialFailure = true;
        refreshEnvironment(environmentId);
      } else if (!isAtomCommandInterrupted(result) && firstError === null) {
        firstError = squashAtomCommandFailure(result);
      }
    }

    clearingAllRef.current = false;
    setClearingAllUpdates(false);
    if (firstError !== null) {
      fail(gt`Could not dismiss`, firstError);
    } else if (anyPartialFailure) {
      Dialog.alert(
        gt`Could not dismiss all items`,
        gt`Some items could not be dismissed. Try again.`,
      );
    }
  };

  const confirmScope = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    const perms = permissionsFor(environmentId);
    if (!perms.canMutateWorkItem || item.delivery === undefined || !begin(key, "confirm_scope")) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(uuidv4()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    if (result._tag === "Success") {
      if (perms.canRefreshDelivery) {
        const refreshResult = await refreshDelivery({
          environmentId,
          input: { id: item.delivery.workItemId },
        });
        end(key);
        refreshEnvironment(environmentId);
        if (refreshResult._tag !== "Success") {
          if (!isAtomCommandInterrupted(refreshResult)) {
            fail(
              gt`Delivery scope confirmed, but refreshing delivery status failed.`,
              squashAtomCommandFailure(refreshResult),
            );
          }
          return;
        }
        recordReceipt(scopedItem, "confirm_scope");
        return;
      }
      end(key);
      recordReceipt(scopedItem, "confirm_scope");
      refreshEnvironment(environmentId);
      return;
    }
    end(key);
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not confirm the delivery scope`, squashAtomCommandFailure(result));
    }
  };

  const refreshDeliveryStatus = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    if (
      !permissionsFor(environmentId).canRefreshDelivery ||
      item.delivery === undefined ||
      !begin(key, "refresh_delivery")
    ) {
      return;
    }
    const result = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "refresh_delivery");
      refreshEnvironment(environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(result));
    }
  };

  const confirmCreate = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    if (!permissionsFor(environmentId).canConfirmIssueCreate || !begin(key, "confirm_create")) {
      return;
    }
    const result = await confirmIssueCreate({ environmentId, input: { itemId: item.id } });
    end(key);
    if (result._tag === "Success") {
      refreshEnvironment(environmentId);
      if (result.value.ok === false) {
        fail(
          gt`Could not create the issue`,
          new Error(result.value.message ?? m(msg("An error occurred."))),
        );
        return;
      }
      recordReceipt(scopedItem, "confirm_create");
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      if (issueUrl === null) {
        Dialog.alert(
          gt`Issue creation started`,
          message ?? gt`The issue creation session was started.`,
        );
      } else if (message !== null && message.trim() !== "") {
        Dialog.alert(gt`Issue created`, `${message}\n${issueUrl}`);
      }
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) options.onOpenThread(openedThreadId, environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not create the issue`, squashAtomCommandFailure(result));
    }
  };

  const runTriageAction = async (
    scopedItem: ScopedBotRouterInboxItem,
    action: BotRouterTriageAction,
    triageOptions?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
  ) => {
    const { environmentId, item, key } = scopedItem;
    if (!permissionsFor(environmentId).canActOnTriage || !begin(key, action)) return;
    const result = await actOnTriage({
      environmentId,
      input: {
        itemId: item.id,
        action,
        ...(triageOptions?.projectId === undefined ? {} : { projectId: triageOptions.projectId }),
        ...(triageOptions?.threadId === undefined ? {} : { threadId: triageOptions.threadId }),
      },
    });
    end(key);
    if (result._tag === "Success") {
      refreshEnvironment(environmentId);
      if (result.value.ok === false) {
        fail(
          gt`Could not handle the issue proposal`,
          new Error(result.value.message ?? m(msg("An error occurred."))),
        );
        return;
      }
      if (action === "start_lane") {
        recordReceipt(scopedItem, "start_lane");
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) options.onOpenThread(openedThreadId, environmentId);
        else Dialog.alert(gt`Thread started`, result.value.message ?? gt`The thread was started.`);
        return;
      }
      if (action === "continue_thread") {
        recordReceipt(scopedItem, "continue_thread");
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) options.onOpenThread(openedThreadId, environmentId);
        else {
          Dialog.alert(gt`Sent to existing thread`, gt`The issue was sent to the existing thread.`);
        }
        return;
      }
      if (action === "clarify") {
        recordReceipt(scopedItem, "clarify");
        const prompt = result.value.clarificationPrompt;
        const botThreadId =
          result.value.threadId ?? derived.botThreadIdByEnv.get(environmentId) ?? null;
        if (prompt === null || prompt.trim() === "") return;
        if (botThreadId === null) {
          Dialog.alert(gt`Ask the Bot to clarify`, prompt);
          return;
        }
        const draftKey = scopedThreadKey({ environmentId, threadId: botThreadId });
        const existing = getComposerDraftSnapshot(draftKey).text;
        appendComposerDraftText(draftKey, existing.trim() === "" ? prompt : `\n\n${prompt}`);
        const alreadyOnBotThread =
          options.currentThreadId === botThreadId &&
          (options.currentEnvironmentId === undefined ||
            options.currentEnvironmentId === null ||
            options.currentEnvironmentId === environmentId);
        if (!alreadyOnBotThread) options.onOpenThread(botThreadId, environmentId);
        return;
      }
      if (action === "add_todo") {
        recordReceipt(scopedItem, "add_todo");
        Dialog.alert(gt`Added to the Todo list`, gt`Saved to the Delivery ledger Todo list.`);
        return;
      }
      recordReceipt(scopedItem, "ignore");
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not handle the issue proposal`, squashAtomCommandFailure(result));
    }
  };

  const createMcm = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    if (item.delivery === undefined) return;
    const activeThreadId = item.delivery.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      options.onOpenThread(activeThreadId, environmentId);
      return;
    }
    if (!permissionsFor(environmentId).canCreateMcm || !begin(key, "create_mcm")) return;
    const result = await createMcmPlan({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(key);
    if (result._tag === "Success") {
      recordReceipt(scopedItem, "create_mcm");
      refreshEnvironment(environmentId);
      options.onOpenThread(result.value.threadId, environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not create the MCM plan`, squashAtomCommandFailure(result));
    }
  };

  const skipRelease = async (scopedItem: ScopedBotRouterInboxItem) => {
    const { environmentId, item, key } = scopedItem;
    const perms = permissionsFor(environmentId);
    if (
      !perms.canSkipRelease ||
      !perms.canRefreshDelivery ||
      item.delivery === undefined ||
      !begin(key, "skip_release")
    ) {
      return;
    }
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(uuidv4()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    if (result._tag !== "Success") {
      end(key);
      if (!isAtomCommandInterrupted(result)) {
        fail(gt`Could not skip release`, squashAtomCommandFailure(result));
      }
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    end(key);
    refreshEnvironment(environmentId);
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        Dialog.alert(
          gt`Choose the completed ONES state`,
          gt`Release was skipped. Select a completed state to finish this delivery.`,
        );
        return;
      }
      recordReceipt(scopedItem, "skip_release");
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult)) {
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(refreshResult));
    }
  };

  const resolvePrimaryAction = (
    scopedItem: ScopedBotRouterInboxItem,
    primaryOptions?: { readonly projectId?: ProjectId; readonly selectedProjectId?: ProjectId },
  ): MobileBotPrimaryInboxAction | null => {
    const { environmentId, item, key } = scopedItem;
    const perms = permissionsFor(environmentId);
    const kind = resolveBotInboxPrimaryKind(
      item,
      perms,
      primaryOptions?.selectedProjectId === undefined
        ? undefined
        : { selectedProjectId: primaryOptions.selectedProjectId },
    );
    if (kind === null) return null;
    const activeKind = busyByKey[key];
    const run = () => {
      switch (kind) {
        case "reset_circuit":
          void performWatchdogAction(scopedItem, "reset_circuit");
          return;
        case "recover_now":
          void performWatchdogAction(scopedItem, "recover_now");
          return;
        case "approve":
          void approve(scopedItem);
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
            item.triage?.matchedThread !== undefined
              ? { threadId: item.triage.matchedThread.threadId }
              : undefined,
          );
          return;
        case "start_lane":
          void runTriageAction(
            scopedItem,
            "start_lane",
            primaryOptions?.projectId !== undefined
              ? { projectId: primaryOptions.projectId }
              : undefined,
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
      label: formatBotInboxPrimaryActionLabel(kind, item, m),
      busy: activeKind === kind,
      disabled: activeKind !== undefined,
      run,
    };
  };

  const actionsFor = (scopedItem: ScopedBotRouterInboxItem): MobileBotInboxCardActions => {
    const activeBusy = busyByKey[scopedItem.key];
    return {
      existingLaneIds:
        derived.existingLaneIdsByEnv.get(scopedItem.environmentId) ?? EMPTY_STRING_SET,
      busyByItemId: activeBusy === undefined ? {} : { [scopedItem.item.id]: activeBusy },
      permissions: permissionsFor(scopedItem.environmentId),
      performWatchdogAction: (_item, action, force) =>
        performWatchdogAction(scopedItem, action, force),
      approve: (_item, decision) => approve(scopedItem, decision),
      decline: () => decline(scopedItem),
      answerUserInput: (_item, answers) => answerUserInput(scopedItem, answers),
      muteThread: (_item, minutes) => muteThread(scopedItem, minutes),
      pauseSupervision: () => pauseSupervision(scopedItem),
      dismiss: () => dismiss(scopedItem),
      confirmScope: () => confirmScope(scopedItem),
      refreshDeliveryStatus: () => refreshDeliveryStatus(scopedItem),
      confirmCreate: () => confirmCreate(scopedItem),
      createMcm: () => createMcm(scopedItem),
      skipRelease: () => skipRelease(scopedItem),
      runTriageAction: (_item, action, triageOptions) =>
        runTriageAction(scopedItem, action, triageOptions),
      resolvePrimaryAction: (_item, primaryOptions) =>
        resolvePrimaryAction(scopedItem, primaryOptions),
    };
  };

  const activeKeys = new Set<string>();
  for (const entry of derived.aggregation.needsYou) activeKeys.add(entry.key);
  for (const entry of derived.aggregation.updates) {
    for (const item of entry.group.items) {
      activeKeys.add(`${entry.environmentId}:${item.id}`);
    }
  }
  const filteredReceipts =
    options.filterEnvironmentId == null
      ? rawReceipts
      : rawReceipts.filter((receipt) => receipt.environmentId === options.filterEnvironmentId);
  const settledReceipts = visibleSettledReceipts(filteredReceipts, activeKeys);

  const canDismissAnyUpdates = derived.updates.some(
    (entry) => permissionsFor(entry.environmentId).canDismiss,
  );
  const hasAnyHistory =
    settledReceipts.length > 0 ||
    derived.updates.length > 0 ||
    (options.filterEnvironmentId == null
      ? [...derived.hasHistoryByEnv.values()].some(Boolean)
      : derived.hasHistoryByEnv.get(options.filterEnvironmentId) === true);

  return {
    targets,
    environmentIds: derived.environmentIds,
    aggregation: derived.aggregation,
    needsYou: derived.needsYou,
    updates: derived.updates,
    existingLaneIdsByEnv: derived.existingLaneIdsByEnv,
    settledReceipts,
    hasAnyHistory,
    busyByKey,
    busyGroupKeys,
    clearingAllUpdates,
    canDismissAnyUpdates,
    permissionsFor,
    refreshEnvironment,
    refreshAll,
    performWatchdogAction,
    approve,
    decline,
    answerUserInput,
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
    resolvePrimaryAction,
    actionsFor,
  };
}

export type MobileMultiEnvBotInboxActions = ReturnType<typeof useMobileMultiEnvBotInboxActions>;
export type { BotRouterUpdateGroup };
