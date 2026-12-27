import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useAtomValue } from "@effect/atom-react";
import {
  formatBotInboxSummary,
  parseBotMemoryEntries,
  resolveBotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  DEFAULT_BOT_ICON,
  type EnvironmentId,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  BookOpenIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownLeftIcon,
  GitBranchIcon,
  MessageCircleIcon,
  PictureInPicture2Icon,
  SettingsIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { isBotThread, selectBotSupervisedThreads } from "../../lib/bot";
import { queueBotHandoff } from "../../lib/botHandoff";
import { cn } from "../../lib/utils";
import { useNativeTitlebarHeight } from "../../lib/windowControlsOverlay";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { threadPopoutsSupported } from "../../threadPopoutStore";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { usePortalContainer } from "../ui/portal-container";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import { BotPetIcon } from "./BotPetIcon";
import {
  closeBotAmbientSheet,
  setBotAmbientFilterEnvironmentId,
  setBotAmbientTab,
  useBotAmbientState,
  type BotAmbientTab,
} from "./botAmbientStore";
import {
  useAllEnvironmentsBotData,
  type BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";
import {
  buildDecisionStreamEntries,
  useMultiEnvBotInboxActions,
} from "./useMultiEnvBotInboxActions";

const MAX_MEMORY_PREVIEW_ITEMS = 5;

function launchBotCompanionPopout(): void {
  void import("./BotCompanionPopout").then((mod) => mod.openBotCompanionPopout());
}

function isInteractiveKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]',
    ) !== null
  );
}

interface AggregatedActiveThreadRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly branch: string | null;
  readonly status: "attention" | "running" | "failed" | "idle";
  readonly updatedAt: string;
  readonly laneThreadId: ThreadId | null;
  readonly laneExists: boolean;
}

const ACTIVE_ROW_STATUS_RANK: Readonly<Record<AggregatedActiveThreadRow["status"], number>> = {
  attention: 0,
  failed: 1,
  running: 2,
  idle: 3,
};

const ACTIVE_ROW_DOT_CLASS: Readonly<Record<AggregatedActiveThreadRow["status"], string>> = {
  attention: "bg-warning",
  failed: "bg-destructive",
  running: "bg-info",
  idle: "bg-muted-foreground/45",
};

/**
 * Global floating Bot sheet mounted above all coding routes. Stays dormant with zero extra
 * subscriptions while closed so opening never changes routes or drops active drafts.
 */
export function BotAmbientSheet() {
  const ambient = useBotAmbientState();
  if (!ambient.open) return null;
  return <BotAmbientSheetOpen />;
}

function BotAmbientSheetOpen() {
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const ambient = useBotAmbientState();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const viewportStyle: CSSProperties = {
    paddingTop: `max(1rem, 6vh, ${nativeTitlebarHeight + 8}px)`,
  };

  return (
    <DialogPrimitive.Root
      open={ambient.open}
      onOpenChange={(open) => {
        if (!open) closeBotAmbientSheet();
      }}
    >
      <DialogPrimitive.Portal container={portalContainer}>
        <DialogPrimitive.Backdrop
          forceRender
          data-bot-ambient-backdrop
          className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
        />
        <DialogPrimitive.Viewport
          style={viewportStyle}
          className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center px-4 pb-6 [-webkit-app-region:no-drag]"
        >
          <DialogPrimitive.Popup
            data-bot-ambient-sheet
            initialFocus={inputRef}
            className="dialog-glass pointer-events-auto flex max-h-[min(78vh,42rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border text-popover-foreground outline-none transition-[opacity,transform] duration-150 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
          >
            <DialogPrimitive.Title className="sr-only">
              {gt`Bot floating panel`}
            </DialogPrimitive.Title>
            <BotAmbientPanelContent
              mode="sheet"
              inputRef={inputRef}
              onClose={closeBotAmbientSheet}
            />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function BotAmbientPanelContent({
  mode,
  inputRef: externalInputRef,
  onClose,
}: {
  readonly mode: "sheet" | "companion";
  readonly inputRef?: RefObject<HTMLInputElement | null> | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const ambient = useBotAmbientState();
  const { shownTarget } = useShownThreadRouteTarget();
  const currentThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const currentThreadShell = useQuietThreadShell(currentThreadRef);
  const visibleThreads = useQuietThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const delegatedUnderParent = useDelegatedUnderParent();

  const currentProject =
    currentThreadShell !== null
      ? (projects.find(
          (project) =>
            project.environmentId === currentThreadShell.environmentId &&
            project.id === currentThreadShell.projectId &&
            !project.isScratch,
        ) ?? null)
      : null;

  const isCurrentBotThread =
    currentThreadShell !== null && isBotThread(currentThreadShell, serverConfigs);
  const liveContext =
    currentThreadShell !== null && !isCurrentBotThread
      ? {
          environmentId: currentThreadShell.environmentId,
          threadId: currentThreadShell.id,
          projectTitle: currentProject?.title ?? null,
          branch: currentThreadShell.branch?.trim() || null,
          threadTitle: currentThreadShell.title,
        }
      : null;

  const [celebrating, setCelebrating] = useState(false);
  const celebrateTimerRef = useRef<number | null>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = externalInputRef ?? localInputRef;
  const [draft, setDraft] = useState("");
  const [contextDetached, setContextDetached] = useState(false);
  const [focusedKey, setFocusedKey] = useState<string | null>(ambient.focusedItemKey);
  const [syncedAmbientFocusKey, setSyncedAmbientFocusKey] = useState<string | null>(
    ambient.focusedItemKey,
  );
  if (ambient.focusedItemKey !== syncedAmbientFocusKey) {
    setSyncedAmbientFocusKey(ambient.focusedItemKey);
    if (ambient.focusedItemKey !== null) {
      setFocusedKey(ambient.focusedItemKey);
    }
  }
  const [updatesOpen, setUpdatesOpen] = useState(false);

  const botData = useAllEnvironmentsBotData({
    preferredEnvironmentId: ambient.filterEnvironmentId ?? liveContext?.environmentId ?? undefined,
    celebrating,
  });

  const validFilterEnvId =
    ambient.filterEnvironmentId !== null &&
    botData.targets.some((target) => target.environmentId === ambient.filterEnvironmentId)
      ? ambient.filterEnvironmentId
      : null;

  const filteredTargets =
    validFilterEnvId !== null
      ? botData.targets.filter((target) => target.environmentId === validFilterEnvId)
      : botData.targets;

  const dispatchTarget: BotEnvironmentOverviewEntry | null =
    (validFilterEnvId !== null
      ? botData.targets.find((target) => target.environmentId === validFilterEnvId)
      : liveContext?.environmentId !== null && liveContext?.environmentId !== undefined
        ? botData.targets.find((target) => target.environmentId === liveContext.environmentId)
        : undefined) ??
    botData.activeTarget ??
    botData.targets[0] ??
    null;

  const filteredNeedsYou =
    validFilterEnvId !== null
      ? botData.aggregated.needsYou.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.needsYou;

  const filteredUpdates =
    validFilterEnvId !== null
      ? botData.aggregated.updates.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.updates;

  const environmentIds = botData.targets.map((target) => target.environmentId);

  const actions = useMultiEnvBotInboxActions({
    environmentIds,
    activeItems: botData.aggregated.needsYou,
    onRefreshEnvironment: botData.refreshEnvironment,
    onNavigateStart: () => {
      if (mode === "companion") {
        void window.desktopBridge?.revealWindow();
      } else {
        onClose();
      }
    },
    onActionSettled: () => {
      if (filteredNeedsYou.length <= 1) {
        setCelebrating(true);
        if (celebrateTimerRef.current !== null) {
          window.clearTimeout(celebrateTimerRef.current);
        }
        celebrateTimerRef.current = window.setTimeout(() => {
          celebrateTimerRef.current = null;
          setCelebrating(false);
        }, 2000);
      }
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief post-clear celebration timer on unmount
  useEffect(
    () => () => {
      if (celebrateTimerRef.current !== null) {
        window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = null;
      }
    },
    [],
  );

  const filteredReceipts =
    validFilterEnvId !== null
      ? actions.settledReceipts.filter((receipt) => receipt.environmentId === validFilterEnvId)
      : actions.settledReceipts;

  const decisionEntries = buildDecisionStreamEntries(
    filteredNeedsYou,
    filteredReceipts,
    actions.receiptsByKey,
  );
  const indexedDecisionEntries: Array<{
    readonly entry: (typeof decisionEntries)[number];
    readonly displayIndex: number;
  }> = [];
  let pendingCounter = 0;
  for (const entry of decisionEntries) {
    if (entry.kind === "pending") {
      indexedDecisionEntries.push({ entry, displayIndex: pendingCounter });
      pendingCounter += 1;
    } else {
      indexedDecisionEntries.push({ entry, displayIndex: -1 });
    }
  }
  const visiblePendingEntries = decisionEntries.filter((entry) => entry.kind === "pending");
  const pendingCount = pendingCounter;

  const effectiveFocusedKey =
    focusedKey !== null && visiblePendingEntries.some((entry) => entry.key === focusedKey)
      ? focusedKey
      : (visiblePendingEntries[0]?.key ?? null);

  // Safe j/k and arrow-key highlight navigation across pending decisions; never binds Enter or
  // single keys to approve, decline, or mutate an item.
  const pendingKeysSignature = visiblePendingEntries.map((entry) => entry.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches keyboard list navigation while the decisions tab is visible
  useEffect(() => {
    if (ambient.activeTab !== "decisions") return;
    const keys = pendingKeysSignature === "" ? [] : pendingKeysSignature.split("\n");
    if (keys.length <= 1) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isInteractiveKeyboardTarget(event.target)
      ) {
        return;
      }
      if (
        event.key !== "j" &&
        event.key !== "k" &&
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp"
      ) {
        return;
      }
      const currentIndex =
        effectiveFocusedKey === null ? 0 : Math.max(0, keys.indexOf(effectiveFocusedKey));
      const delta = event.key === "j" || event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = Math.max(0, Math.min(keys.length - 1, currentIndex + delta));
      const nextKey = keys[nextIndex];
      if (nextKey !== undefined && nextKey !== effectiveFocusedKey) {
        event.preventDefault();
        setFocusedKey(nextKey);
        actions.guardOnItemSwitch();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [actions, ambient.activeTab, effectiveFocusedKey, pendingKeysSignature]);

  const existingLaneKeys = new Set<string>();
  for (const target of botData.targets) {
    for (const lane of target.overview?.lanes ?? []) {
      if (lane.laneExists) {
        existingLaneKeys.add(`${target.environmentId}:${String(lane.laneThreadId)}`);
      }
    }
  }

  // Aggregate supervised active threads across all filtered connected machines.
  const activeThreadRows: AggregatedActiveThreadRow[] = [];
  for (const target of filteredTargets) {
    const { supervised } = selectBotSupervisedThreads({
      environmentId: target.environmentId,
      settings: target.settings,
      threads: visibleThreads,
      delegatedUnderParent,
    });
    const lanesByTargetId = new Map(
      (target.overview?.lanes ?? []).map((lane) => [String(lane.targetThreadId), lane]),
    );
    for (const thread of supervised) {
      const lane = lanesByTargetId.get(String(thread.id)) ?? null;
      const project = projects.find(
        (candidate) =>
          candidate.environmentId === target.environmentId &&
          candidate.id === thread.projectId &&
          !candidate.isScratch,
      );
      const laneState = lane !== null ? resolveBotSupervisionLaneState(lane) : null;
      const status: AggregatedActiveThreadRow["status"] =
        thread.hasPendingApprovals || thread.hasPendingUserInput || laneState === "attention"
          ? "attention"
          : thread.source.status === "failed" || laneState === "failed"
            ? "failed"
            : isThreadWorking(thread) || laneState === "running"
              ? "running"
              : "idle";
      activeThreadRows.push({
        key: `${target.environmentId}:${thread.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        threadId: thread.id,
        title: thread.title,
        projectTitle: project?.title ?? null,
        branch: thread.branch?.trim() || null,
        status,
        updatedAt: thread.updatedAt,
        laneThreadId: lane?.laneThreadId ?? null,
        laneExists: lane?.laneExists === true,
      });
    }
  }
  activeThreadRows.sort(
    (left, right) =>
      ACTIVE_ROW_STATUS_RANK[left.status] - ACTIVE_ROW_STATUS_RANK[right.status] ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );

  const runningCount = activeThreadRows.filter((row) => row.status === "running").length;
  const showEnvironmentMeta = botData.targets.length > 1;
  const primaryBotName = dispatchTarget?.botName ?? botData.activeTarget?.botName ?? "Bot";
  const primaryBotIcon = dispatchTarget?.settings.botIcon ?? DEFAULT_BOT_ICON;

  const submitCommand = () => {
    const trimmed = draft.trim();
    if (trimmed.length === 0 || dispatchTarget === null) return;
    const contextParts: string[] = [];
    if (liveContext !== null && !contextDetached) {
      if (liveContext.projectTitle) contextParts.push(`Project: ${liveContext.projectTitle}`);
      if (liveContext.branch) contextParts.push(`Branch: ${liveContext.branch}`);
      if (liveContext.threadTitle) contextParts.push(`Thread: ${liveContext.threadTitle}`);
      if (liveContext.threadId) contextParts.push(`Thread id: ${liveContext.threadId}`);
    }
    const handoffPrompt =
      contextParts.length > 0 ? `[Context: ${contextParts.join(" · ")}]\n${trimmed}` : trimmed;
    queueBotHandoff(dispatchTarget.environmentId, handoffPrompt);
    setDraft("");
    closeBotAmbientSheet();
    void navigate({
      to: "/bot",
      search: { env: dispatchTarget.environmentId, view: "router" },
    });
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      if (draft.trim().length > 0 && dispatchTarget !== null) {
        event.preventDefault();
        submitCommand();
      }
      return;
    }
    // Let ArrowDown move focus safely down the decision list only when the input is empty.
    if (
      event.key === "ArrowDown" &&
      draft.length === 0 &&
      ambient.activeTab === "decisions" &&
      visiblePendingEntries.length > 1
    ) {
      const currentIndex =
        effectiveFocusedKey === null
          ? 0
          : Math.max(
              0,
              visiblePendingEntries.findIndex((entry) => entry.key === effectiveFocusedKey),
            );
      const next =
        visiblePendingEntries[Math.min(visiblePendingEntries.length - 1, currentIndex + 1)];
      if (next !== undefined && next.key !== effectiveFocusedKey) {
        event.preventDefault();
        setFocusedKey(next.key);
        actions.guardOnItemSwitch();
      }
    }
  };

  const openBrief = () => {
    if (mode === "companion") {
      void window.desktopBridge?.revealWindow();
    } else {
      onClose();
    }
    const envId = validFilterEnvId ?? dispatchTarget?.environmentId;
    void navigate({
      to: "/bot",
      search: envId !== undefined ? { env: envId } : {},
    });
  };

  const resolveItemMetadata = (
    environmentId: EnvironmentId,
    targetThreadId: ThreadId | null,
    deliveryProjectId: string | undefined,
  ) => {
    const shell =
      targetThreadId !== null
        ? (visibleThreads.find(
            (thread) => thread.environmentId === environmentId && thread.id === targetThreadId,
          ) ?? null)
        : null;
    const projectId = shell?.projectId ?? deliveryProjectId ?? null;
    const project =
      projectId !== null
        ? (projects.find(
            (candidate) =>
              candidate.environmentId === environmentId &&
              candidate.id === projectId &&
              !candidate.isScratch,
          ) ?? null)
        : null;
    return {
      projectTitle: project?.title ?? null,
      branch: shell?.branch?.trim() || null,
    };
  };

  const microBriefSummary =
    pendingCount > 0
      ? runningCount > 0
        ? gt`${plural(
            { count: runningCount },
            {
              one: part`${{ count: runningCount }} active`,
              other: part`${{ count: runningCount }} active`,
            },
          )} · ${plural(
            { count: pendingCount },
            {
              one: part`${{ count: pendingCount }} waiting for your call`,
              other: part`${{ count: pendingCount }} waiting for your call`,
            },
          )}`
        : gt`${plural(
            { count: pendingCount },
            {
              one: part`${{ count: pendingCount }} decision waiting for your call`,
              other: part`${{ count: pendingCount }} decisions waiting for your call`,
            },
          )}`
      : runningCount > 0
        ? gt`All clear · ${plural(
            { count: runningCount },
            {
              one: part`${{ count: runningCount }} supervised thread running`,
              other: part`${{ count: runningCount }} supervised threads running`,
            },
          )}`
        : gt`All clear · ${{ name: primaryBotName }} is standing by`;

  const canPopOutCompanion = mode === "sheet" && threadPopoutsSupported;

  const tabs: ReadonlyArray<{
    readonly id: BotAmbientTab;
    readonly label: string;
    readonly count?: number;
  }> = [
    { id: "decisions", label: gt`Needs call`, count: pendingCount },
    { id: "active", label: gt`In progress`, count: activeThreadRows.length },
    { id: "brain", label: gt`Brain & routines` },
  ];

  const isCompanion = mode === "companion";

  return (
    <div
      data-bot-companion-panel={isCompanion ? "" : undefined}
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", isCompanion && "h-full")}
    >
      {botData.targets.length === 0 ? (
        <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
          <BotPetIcon icon={DEFAULT_BOT_ICON} visualState="offline" iconClassName="size-8" />
          <div className="flex max-w-sm flex-col gap-1">
            <p className="text-sm font-semibold text-foreground">{gt`Bot is turned off`}</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {gt`Enable Bot in Labs settings on a connected machine to review approvals and coordinate threads here.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="default"
              onClick={() => {
                if (isCompanion) void window.desktopBridge?.revealWindow();
                else onClose();
                void navigate({ to: "/settings/labs", hash: "bot-beta" });
              }}
            >
              {gt`Open Labs settings`}
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              {gt`Close`}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div
            className={cn(
              "flex items-center gap-2.5 border-b border-border/65 px-4 py-3",
              isCompanion && "pt-8 [-webkit-app-region:drag]",
            )}
          >
            <BotPetIcon
              icon={primaryBotIcon}
              petStyle={dispatchTarget?.effectivePetStyle}
              environmentId={dispatchTarget?.environmentId}
              visualState={botData.visualState}
              iconClassName="size-4"
            />
            <input
              ref={inputRef}
              type="text"
              value={draft}
              data-bot-ambient-input
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={
                dispatchTarget !== null && showEnvironmentMeta
                  ? gt`Hand off to ${{ name: primaryBotName }} on ${{ machine: dispatchTarget.label }}…`
                  : gt`Hand off a task or question to ${{ name: primaryBotName }}…`
              }
              aria-label={gt`Command for ${{ name: primaryBotName }}`}
              className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none [-webkit-app-region:no-drag] placeholder:text-placeholder"
            />
            {draft.trim().length > 0 && dispatchTarget !== null ? (
              <Button
                size="xs"
                variant="default"
                className="[-webkit-app-region:no-drag]"
                onClick={submitCommand}
                aria-label={gt`Send to ${{ name: primaryBotName }}`}
              >
                <CornerDownLeftIcon aria-hidden strokeWidth={1.5} />
                {gt`Send`}
              </Button>
            ) : null}
            {canPopOutCompanion ? (
              <SharedTooltipTrigger
                label={gt`Pop out companion window`}
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Pop out companion window`}
                    onClick={launchBotCompanionPopout}
                  />
                }
              >
                <PictureInPicture2Icon aria-hidden strokeWidth={1.5} className="size-3.5" />
              </SharedTooltipTrigger>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              className="[-webkit-app-region:no-drag]"
              onClick={openBrief}
            >
              {gt`Open brief`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              className="[-webkit-app-region:no-drag]"
              onClick={onClose}
              aria-label={isCompanion ? gt`Close companion window` : gt`Close floating panel`}
            >
              {isCompanion ? (
                <XIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
              ) : (
                <Kbd variant="subtle">Esc</Kbd>
              )}
            </Button>
          </div>

          {liveContext !== null || botData.targets.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/55 px-4 py-2 text-xs">
              {liveContext !== null ? (
                <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  <span className="shrink-0 text-2xs font-medium text-muted-foreground/80">
                    {contextDetached ? gt`Context detached` : gt`Context`}
                  </span>
                  {!contextDetached ? (
                    <>
                      {liveContext.projectTitle !== null ? (
                        <span
                          data-privacy="project"
                          className="max-w-32 truncate font-medium text-foreground/85"
                        >
                          {liveContext.projectTitle}
                        </span>
                      ) : null}
                      {liveContext.branch !== null ? (
                        <span className="inline-flex max-w-28 items-center gap-0.5 font-mono text-2xs">
                          <GitBranchIcon
                            aria-hidden
                            strokeWidth={1.5}
                            className="size-3 shrink-0"
                          />
                          <span
                            data-privacy={
                              isSensitiveBranchName(liveContext.branch) ? "title" : undefined
                            }
                            className="truncate"
                          >
                            {liveContext.branch}
                          </span>
                        </span>
                      ) : null}
                      {liveContext.threadTitle !== null ? (
                        <span
                          data-privacy="title"
                          className="hidden max-w-44 truncate text-2xs sm:inline"
                        >
                          {liveContext.threadTitle}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        aria-label={gt`Detach thread context`}
                        onClick={() => setContextDetached(true)}
                        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                      >
                        <XIcon aria-hidden strokeWidth={1.5} className="size-3" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setContextDetached(false)}
                      className="cursor-pointer text-2xs font-medium text-foreground/80 underline-offset-2 hover:underline"
                    >
                      {gt`Attach`}
                    </button>
                  )}
                </div>
              ) : (
                <span className="text-2xs text-muted-foreground">
                  {gt`Across all connected workspaces`}
                </span>
              )}

              <div
                role="group"
                aria-label={gt`Filter by machine`}
                className="flex flex-wrap items-center gap-1"
              >
                {botData.targets.length > 1 ? (
                  <>
                    <button
                      type="button"
                      aria-pressed={validFilterEnvId === null}
                      onClick={() => setBotAmbientFilterEnvironmentId(null)}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        validFilterEnvId === null
                          ? "bg-foreground text-background"
                          : "bg-muted/70 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{gt`All machines (${{ count: botData.targets.length }})`}</span>
                    </button>
                    {botData.targets.map((target) => {
                      const envSummary = botData.aggregated.byEnvironment.get(target.environmentId);
                      const selected = validFilterEnvId === target.environmentId;
                      return (
                        <button
                          key={target.environmentId}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setBotAmbientFilterEnvironmentId(target.environmentId)}
                          className={cn(
                            "inline-flex h-6 max-w-36 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            selected
                              ? "bg-foreground text-background"
                              : "bg-muted/70 text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {envSummary?.hasDanger ? (
                            <span
                              aria-hidden
                              className="size-1.5 shrink-0 rounded-full bg-destructive"
                            />
                          ) : (envSummary?.pendingCount ?? 0) > 0 ? (
                            <span
                              aria-hidden
                              className="size-1.5 shrink-0 rounded-full bg-warning"
                            />
                          ) : null}
                          <span data-privacy="project" className="truncate">
                            {target.label}
                          </span>
                          {(envSummary?.pendingCount ?? 0) > 0 ? (
                            <span className="tabular-nums opacity-80">
                              {envSummary?.pendingCount}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </>
                ) : dispatchTarget !== null ? (
                  <span
                    data-privacy="project"
                    className="rounded-full bg-muted/70 px-2.5 py-0.5 text-2xs font-medium text-muted-foreground"
                  >
                    {dispatchTarget.label}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 border-b border-border/55 px-4 py-1.5">
            <div
              role="tablist"
              aria-label={gt`Bot panel sections`}
              className="flex items-center gap-1"
            >
              {tabs.map((tab) => {
                const active = ambient.activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setBotAmbientTab(tab.id)}
                    className={cn(
                      "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      active
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span>{tab.label}</span>
                    {tab.count !== undefined ? (
                      <span
                        className={cn(
                          "tabular-nums text-2xs",
                          active ? "text-foreground/80" : "text-muted-foreground/80",
                        )}
                      >
                        {tab.count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            {ambient.activeTab === "decisions" && visiblePendingEntries.length > 1 ? (
              <span className="hidden text-2xs text-muted-foreground/75 sm:inline">
                {gt`j / k to navigate`}
              </span>
            ) : null}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            {ambient.activeTab === "decisions" ? (
              <div className="flex flex-col gap-1 px-3 py-3">
                <p className="px-3 pb-1 text-xs text-muted-foreground">{microBriefSummary}</p>

                {decisionEntries.length === 0 &&
                filteredTargets.some((target) => target.loading) ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                    <Spinner size="xs" />
                    <span>{gt`Loading decisions…`}</span>
                  </div>
                ) : decisionEntries.length === 0 ? (
                  <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
                    <BotPetIcon
                      icon={primaryBotIcon}
                      petStyle={dispatchTarget?.effectivePetStyle}
                      environmentId={dispatchTarget?.environmentId}
                      visualState={celebrating ? "celebrate" : botData.visualState}
                      iconClassName="size-9"
                    />
                    <div className="flex max-w-xs flex-col gap-1">
                      <p className="text-sm font-medium text-foreground">
                        {gt`No decisions waiting`}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {gt`Approvals, questions, and delivery checks from every connected machine appear here.`}
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    {indexedDecisionEntries.map(({ entry, displayIndex }) => {
                      if (entry.kind === "settled") {
                        return (
                          <BotSettledReceiptRow
                            key={entry.key}
                            receipt={entry.receipt}
                            showEnvironment={showEnvironmentMeta}
                            density="compact"
                            onOpenThread={
                              entry.receipt.targetThreadId !== null
                                ? () =>
                                    actions.openThread(
                                      entry.receipt.environmentId,
                                      entry.receipt.targetThreadId!,
                                    )
                                : undefined
                            }
                          />
                        );
                      }
                      const meta = resolveItemMetadata(
                        entry.scopedItem.environmentId,
                        entry.scopedItem.item.targetThreadId,
                        entry.scopedItem.item.delivery?.projectId,
                      );
                      return (
                        <BotDecisionItem
                          key={entry.key}
                          scopedItem={entry.scopedItem}
                          index={displayIndex}
                          actions={actions}
                          existingLaneKeys={existingLaneKeys}
                          projectTitle={meta.projectTitle}
                          branch={meta.branch}
                          showEnvironment={showEnvironmentMeta}
                          density="compact"
                          focused={entry.key === effectiveFocusedKey}
                          inlineReceipt={entry.receipt}
                          onFocus={() => setFocusedKey(entry.key)}
                          onBeforeNavigate={closeBotAmbientSheet}
                        />
                      );
                    })}
                  </div>
                )}

                {filteredUpdates.length > 0 ? (
                  <div className="mt-2 border-t border-border/50 pt-2">
                    <button
                      type="button"
                      aria-expanded={updatesOpen}
                      onClick={() => setUpdatesOpen((value) => !value)}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    >
                      <ChevronDownIcon
                        aria-hidden
                        strokeWidth={1.5}
                        className={cn(
                          "size-3.5 transition-transform",
                          !updatesOpen && "-rotate-90",
                        )}
                      />
                      <span>{gt`Recent updates (${{ count: filteredUpdates.length }})`}</span>
                    </button>
                    {updatesOpen ? (
                      <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                        {filteredUpdates.map((scopedGroup) => {
                          const busy = actions.busyGroupKeys.has(scopedGroup.key);
                          const canDismiss = actions.permissionsFor(
                            scopedGroup.environmentId,
                          ).canDismiss;
                          const first = scopedGroup.group.items[0];
                          const summary =
                            first === undefined ? "" : formatBotInboxSummary(first, m);
                          return (
                            <li
                              key={scopedGroup.key}
                              className="flex items-start gap-2 rounded-lg px-3 py-1.5 hover:bg-muted/50"
                            >
                              <button
                                type="button"
                                disabled={scopedGroup.group.targetThreadId === null}
                                onClick={() => {
                                  if (scopedGroup.group.targetThreadId !== null) {
                                    actions.openThread(
                                      scopedGroup.environmentId,
                                      scopedGroup.group.targetThreadId,
                                    );
                                  }
                                }}
                                className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left disabled:cursor-default"
                              >
                                <span className="flex items-center gap-1.5">
                                  <span
                                    data-privacy="title"
                                    className="truncate text-xs font-medium text-foreground"
                                  >
                                    {scopedGroup.group.targetTitle}
                                  </span>
                                  {showEnvironmentMeta ? (
                                    <span
                                      data-privacy="project"
                                      className="shrink-0 text-2xs text-muted-foreground"
                                    >
                                      {scopedGroup.environmentLabel}
                                    </span>
                                  ) : null}
                                </span>
                                {summary.trim() !== "" ? (
                                  <span
                                    data-privacy="message"
                                    className="truncate text-2xs text-muted-foreground"
                                  >
                                    {summary}
                                  </span>
                                ) : null}
                              </button>
                              {canDismiss ? (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={busy}
                                  aria-label={gt`Dismiss update`}
                                  onClick={() => void actions.dismissGroup(scopedGroup)}
                                >
                                  {busy ? (
                                    <Spinner size="xs" />
                                  ) : (
                                    <XIcon aria-hidden strokeWidth={1.5} className="size-3" />
                                  )}
                                </Button>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : ambient.activeTab === "active" ? (
              <div className="flex flex-col gap-1 px-3 py-3">
                {activeThreadRows.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                    <p className="text-sm font-medium text-foreground">
                      {gt`No supervised threads running`}
                    </p>
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {gt`Threads supervised by ${{ name: primaryBotName }} across your connected machines will appear here.`}
                    </p>
                  </div>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {activeThreadRows.map((row) => {
                      const statusLabel =
                        row.status === "attention"
                          ? gt`Needs input`
                          : row.status === "failed"
                            ? gt`Failed`
                            : row.status === "running"
                              ? gt`Running`
                              : gt`Supervised`;
                      const timeLabel = formatRelativeTimeLabel(row.updatedAt, undefined, m);
                      return (
                        <li
                          key={row.key}
                          className="flex items-center gap-2 rounded-xl px-3 py-2.5 transition-colors hover:bg-muted/55"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              closeBotAmbientSheet();
                              void navigate({
                                to: "/$environmentId/$threadId",
                                params: buildThreadRouteParams(
                                  scopeThreadRef(row.environmentId, row.threadId),
                                ),
                              });
                            }}
                            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <div className="flex items-center gap-2">
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  ACTIVE_ROW_DOT_CLASS[row.status],
                                )}
                              />
                              <span
                                data-privacy="title"
                                className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                              >
                                {row.title}
                              </span>
                              <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                                {statusLabel}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 ps-3.5 text-2xs text-muted-foreground">
                              <span data-privacy="project" className="font-medium">
                                {row.environmentLabel}
                              </span>
                              {row.projectTitle !== null ? (
                                <>
                                  <span aria-hidden>·</span>
                                  <span data-privacy="project" className="truncate">
                                    {row.projectTitle}
                                  </span>
                                </>
                              ) : null}
                              {row.branch !== null ? (
                                <>
                                  <span aria-hidden>·</span>
                                  <span className="inline-flex items-center gap-0.5 font-mono">
                                    <GitBranchIcon
                                      aria-hidden
                                      strokeWidth={1.5}
                                      className="size-3 shrink-0"
                                    />
                                    <span
                                      data-privacy={
                                        isSensitiveBranchName(row.branch) ? "title" : undefined
                                      }
                                      className="max-w-36 truncate"
                                    >
                                      {row.branch}
                                    </span>
                                  </span>
                                </>
                              ) : null}
                              {timeLabel !== "" ? (
                                <span className="ml-auto shrink-0 tabular-nums">{timeLabel}</span>
                              ) : null}
                            </div>
                          </button>
                          {row.laneExists && row.laneThreadId !== null ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => actions.openLane(row.environmentId, row.laneThreadId!)}
                            >
                              {gt`Log`}
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : filteredTargets.length > 0 ? (
              <AmbientBrainTab
                targets={filteredTargets}
                primaryTarget={dispatchTarget ?? filteredTargets[0]!}
                showEnvironmentLabel={showEnvironmentMeta}
                onClose={() => {
                  if (isCompanion) void window.desktopBridge?.revealWindow();
                  else onClose();
                }}
              />
            ) : null}
          </ScrollArea>
        </>
      )}
    </div>
  );
}

function AmbientBrainTab({
  targets,
  primaryTarget,
  showEnvironmentLabel,
  onClose,
}: {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly primaryTarget: BotEnvironmentOverviewEntry;
  readonly showEnvironmentLabel: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();

  const quickLinks = [
    {
      id: "scheduled-tasks",
      label: gt`Scheduled tasks`,
      icon: CalendarClockIcon,
      onClick: () => {
        onClose();
        void navigate({ to: "/settings/scheduled-tasks" });
      },
    },
    {
      id: "wechat",
      label: gt`WeChat & channels`,
      icon: MessageCircleIcon,
      onClick: () => {
        onClose();
        void navigate({ to: "/settings/access" });
      },
    },
    {
      id: "watchdog",
      label: gt`Watchdog diagnostics`,
      icon: ActivityIcon,
      onClick: () => {
        onClose();
        void navigate({
          to: "/bot",
          search: { env: primaryTarget.environmentId, view: "watchdog" },
        });
      },
    },
    {
      id: "settings",
      label: gt`Bot settings`,
      icon: SettingsIcon,
      onClick: () => {
        onClose();
        void navigate({ to: "/settings/bot" });
      },
    },
  ] as const;

  return (
    <div className="flex flex-col gap-5 px-5 py-4">
      {targets.map((target, index) => (
        <div
          key={target.environmentId}
          className={cn(index > 0 && "border-t border-border/60 pt-4")}
        >
          <AmbientBrainMachineBlock
            target={target}
            showEnvironmentLabel={showEnvironmentLabel || targets.length > 1}
            onClose={onClose}
          />
        </div>
      ))}

      <section className="flex flex-col gap-1 border-t border-border/55 pt-4">
        {quickLinks.map((link) => {
          const Icon = link.icon;
          return (
            <button
              key={link.id}
              type="button"
              onClick={link.onClick}
              className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-foreground/90 transition-colors hover:bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="flex items-center gap-2">
                <Icon aria-hidden strokeWidth={1.5} className="size-4 text-muted-foreground" />
                <span>{link.label}</span>
              </span>
              <ChevronRightIcon
                aria-hidden
                strokeWidth={1.5}
                className="size-3.5 text-muted-foreground"
              />
            </button>
          );
        })}
      </section>
    </div>
  );
}

function AmbientBrainMachineBlock({
  target,
  showEnvironmentLabel,
  onClose,
}: {
  readonly target: BotEnvironmentOverviewEntry;
  readonly showEnvironmentLabel: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(target.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId: target.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: target.environmentId, input: {} }),
  );
  const [savingField, setSavingField] = useState<string | null>(null);

  const memoryEntries = parseBotMemoryEntries(memoryQuery.data?.content ?? "");
  const entryCounts = new Map<string, number>();
  const previewEntries = memoryEntries.slice(0, MAX_MEMORY_PREVIEW_ITEMS).map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
  const enabledTasksCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.enabled,
  ).length;

  const patchSetting = async (field: string, patch: ServerSettingsPatch) => {
    if (!canUpdateSettings || savingField !== null) return;
    setSavingField(field);
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: { patch },
    });
    setSavingField(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot settings`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {showEnvironmentLabel ? (
              <BotPetIcon
                petStyle={target.effectivePetStyle}
                environmentId={target.environmentId}
                iconClassName="size-3.5"
              />
            ) : null}
            <h3 className="text-xs font-semibold text-foreground">{gt`Autonomy boundaries`}</h3>
          </div>
          {showEnvironmentLabel ? (
            <span data-privacy="project" className="text-2xs text-muted-foreground">
              {target.label}
              {enabledTasksCount > 0
                ? ` · ${gt`${plural(
                    { count: enabledTasksCount },
                    {
                      one: part`${{ count: enabledTasksCount }} task`,
                      other: part`${{ count: enabledTasksCount }} tasks`,
                    },
                  )}`}`
                : ""}
            </span>
          ) : null}
        </div>

        <div className="flex flex-col divide-y divide-border/50">
          <div className="flex items-center justify-between gap-3 py-2.5">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">
                {target.settings.botGlobalSupervision
                  ? gt`Supervise all active threads`
                  : gt`Only threads I @-mention`}
              </span>
              <span className="text-2xs text-muted-foreground">
                {gt`Controls which threads ${{ name: target.botName }} watches automatically.`}
              </span>
            </div>
            <Switch
              size="sm"
              checked={target.settings.botGlobalSupervision}
              disabled={!canUpdateSettings || savingField !== null}
              aria-label={gt`Global supervision`}
              onCheckedChange={(checked) =>
                void patchSetting("botGlobalSupervision", {
                  botGlobalSupervision: Boolean(checked),
                })
              }
            />
          </div>

          <div className="flex items-center justify-between gap-3 py-2.5">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">
                {target.settings.botAutoRemediate ? gt`Auto-remediate on` : gt`Ask before fixing`}
              </span>
              <span className="text-2xs text-muted-foreground">
                {gt`Allow background recovery on stalled runs before escalating.`}
              </span>
            </div>
            <Switch
              size="sm"
              checked={target.settings.botAutoRemediate}
              disabled={!canUpdateSettings || savingField !== null}
              aria-label={gt`Auto-remediate`}
              onCheckedChange={(checked) =>
                void patchSetting("botAutoRemediate", { botAutoRemediate: Boolean(checked) })
              }
            />
          </div>

          <div className="flex items-center justify-between gap-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <ShieldCheckIcon
                aria-hidden
                strokeWidth={1.5}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="text-xs font-medium text-foreground">{gt`Command approvals`}</span>
            </div>
            <span className="shrink-0 text-2xs text-muted-foreground">
              {gt`Always requires your approval`}
            </span>
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2 border-t border-border/55 pt-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <BookOpenIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-3.5 text-muted-foreground"
            />
            <h3 className="text-xs font-semibold text-foreground">{gt`MEMORY.md preview`}</h3>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              onClose();
              void navigate({ to: "/bot", search: { env: target.environmentId } });
            }}
          >
            {gt`Open in brief`}
            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
          </Button>
        </div>
        {memoryQuery.isPending && memoryQuery.data === null ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Spinner size="xs" />
            {gt`Loading memory…`}
          </p>
        ) : previewEntries.length > 0 ? (
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
            {previewEntries.map((entry) => (
              <li key={entry.key} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-1.5">
                <span className="font-mono text-2xs tabular-nums text-muted-foreground/75">
                  {String(entry.number).padStart(2, "0")}
                </span>
                <span data-privacy="message" className="min-w-0 break-words">
                  {entry.text}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
        )}
      </section>
    </div>
  );
}
