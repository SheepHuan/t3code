import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { formatBotInboxSummary } from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { DEFAULT_BOT_NAME_MSG, isBotThread } from "../../lib/bot";
import { queueBotHandoff } from "../../lib/botHandoff";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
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
import { buildThreadRouteParams } from "../../threadRoutes";
import { threadPopoutsSupported } from "../../threadPopoutStore";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { usePortalContainer } from "../ui/portal-container";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import {
  BOT_ACTIVE_ROW_DOT_CLASS,
  BotAutonomyBoundaryRows,
  BotMemoryPreviewList,
  collectExistingBotLaneKeys,
  deriveBotSupervisedThreadRows,
  formatBotSupervisedThreadStatusLabel,
  indexDecisionStreamEntries,
  resolveBotInboxItemMetadata,
  useBotBrainMachineState,
} from "./botBriefShared";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import { BotHandoffImageStrip, useBotHandoffImages } from "./BotHandoffImages";
import { BotPetIcon } from "./BotPetIcon";
import { formatBotAmbientMicroBriefSummary } from "./botSuperAgent.logic";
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
  if (!isElementOfAnyWindow(target)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]',
    ) !== null
  );
}

/**
 * Global floating Bot sheet mounted above all coding routes. Keeps `DialogPrimitive.Root`
 * mounted so Base UI restores `finalFocus` cleanly to the composer and runs exit transitions,
 * while portal content (and all Bot subscriptions) only mounts while open.
 */
export function BotAmbientSheet() {
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const ambient = useBotAmbientState();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const viewportStyle: CSSProperties = {
    paddingTop: `max(1.5rem, ${nativeTitlebarHeight + 12}px)`,
    paddingBottom: `max(1.5rem, ${nativeTitlebarHeight + 12}px)`,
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
          className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center justify-center px-4 [-webkit-app-region:no-drag]"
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
  const ownerWindow = useOwnerWindow();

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
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [updatesOpen, setUpdatesOpen] = useState(false);

  const isCompanion = mode === "companion";
  const prepareForNavigation = () => {
    if (isCompanion) {
      void window.desktopBridge?.revealWindow();
    } else {
      onClose();
    }
  };

  const botData = useAllEnvironmentsBotData({
    preferredEnvironmentId: ambient.filterEnvironmentId ?? liveContext?.environmentId ?? undefined,
    celebrating,
  });

  const handoffImages = useBotHandoffImages({
    enableWindowPaste: botData.targets.length > 0,
    focusInputRef: inputRef,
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
    onNavigateStart: prepareForNavigation,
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
  const {
    indexedEntries: indexedDecisionEntries,
    pendingEntries: visiblePendingEntries,
    pendingCount,
  } = indexDecisionStreamEntries(decisionEntries);

  const effectiveFocusedKey =
    focusedKey !== null && visiblePendingEntries.some((entry) => entry.key === focusedKey)
      ? focusedKey
      : (visiblePendingEntries[0]?.key ?? null);

  // Safe j/k and arrow-key highlight navigation across pending decisions; never binds Enter or
  // single keys to approve, decline, or mutate an item.
  const pendingKeysSignature = visiblePendingEntries.map((entry) => entry.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches keyboard list navigation on the owner window while the decisions tab is visible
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
    ownerWindow.addEventListener("keydown", handleKeyDown);
    return () => ownerWindow.removeEventListener("keydown", handleKeyDown);
  }, [actions, ambient.activeTab, effectiveFocusedKey, ownerWindow, pendingKeysSignature]);

  const existingLaneKeys = collectExistingBotLaneKeys(botData.targets);
  const activeThreadRows = deriveBotSupervisedThreadRows({
    targets: filteredTargets,
    visibleThreads,
    projects,
    delegatedUnderParent,
  });

  const runningCount = activeThreadRows.filter((row) => row.status === "running").length;
  const showEnvironmentMeta = botData.targets.length > 1;
  const primaryBotName =
    dispatchTarget?.botName ?? botData.activeTarget?.botName ?? m(DEFAULT_BOT_NAME_MSG);

  const canSubmitCommand =
    (draft.trim().length > 0 || handoffImages.images.length > 0) &&
    handoffImages.preparingCount === 0 &&
    dispatchTarget !== null;

  const submitCommand = () => {
    const trimmed = draft.trim();
    if (handoffImages.preparingCount > 0 || dispatchTarget === null) return;
    if (trimmed.length === 0 && handoffImages.images.length === 0) return;
    const images = handoffImages.takeImages();
    const contextParts: string[] = [];
    if (liveContext !== null && !contextDetached) {
      if (liveContext.projectTitle) contextParts.push(`Project: ${liveContext.projectTitle}`);
      if (liveContext.branch) contextParts.push(`Branch: ${liveContext.branch}`);
      if (liveContext.threadTitle) contextParts.push(`Thread: ${liveContext.threadTitle}`);
      if (liveContext.threadId) contextParts.push(`Thread id: ${liveContext.threadId}`);
    }
    const handoffPrompt =
      contextParts.length > 0
        ? trimmed.length > 0
          ? `[Context: ${contextParts.join(" · ")}]\n${trimmed}`
          : `[Context: ${contextParts.join(" · ")}]`
        : trimmed;
    queueBotHandoff(
      dispatchTarget.environmentId,
      handoffPrompt,
      images.length > 0 ? { images } : undefined,
    );
    setDraft("");
    prepareForNavigation();
    void navigate({
      to: "/bot",
      search: { env: dispatchTarget.environmentId, view: "router" },
    });
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      if (canSubmitCommand) {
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
    prepareForNavigation();
    const envId = validFilterEnvId ?? dispatchTarget?.environmentId;
    void navigate({
      to: "/bot",
      search: envId !== undefined ? { env: envId } : {},
    });
  };

  const microBriefSummary = formatBotAmbientMicroBriefSummary(
    {
      runningCount,
      pendingCount,
      botName: primaryBotName,
    },
    m,
  );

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

  return (
    <div
      data-bot-companion-panel={isCompanion ? "" : undefined}
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", isCompanion && "h-full")}
    >
      {isCompanion ? (
        <div
          data-bot-companion-titlebar
          className="flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b border-border/65 px-3 [[data-popout-window-buttons]_&]:pl-(--desktop-window-controls-inset) wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:drag]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <BotPetIcon
              petStyle={dispatchTarget?.effectivePetStyle}
              environmentId={dispatchTarget?.environmentId}
              visualState={botData.targets.length === 0 ? "offline" : botData.visualState}
              iconClassName="size-4"
            />
            <span className="truncate text-xs font-semibold text-foreground">{primaryBotName}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
            {botData.targets.length > 0 ? (
              <Button size="xs" variant="ghost" onClick={openBrief}>
                {gt`Open brief`}
                <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={onClose}
              aria-label={gt`Close companion window`}
            >
              <XIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      {botData.targets.length === 0 ? (
        <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
          <BotPetIcon visualState="offline" iconClassName="size-8" />
          <div className="flex max-w-sm flex-col gap-1">
            <p className="text-sm font-semibold text-foreground">
              {botData.hiddenByEnvironmentFilter
                ? gt`No Bot-enabled environments selected`
                : gt`Bot is turned off`}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {botData.hiddenByEnvironmentFilter
                ? gt`Clear the environment filter to view Bot across all connected environments.`
                : gt`Enable Bot in Labs settings on a connected machine to review approvals and coordinate threads here.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {botData.hiddenByEnvironmentFilter && botData.clearEnvironmentFilter ? (
              <Button size="sm" variant="default" onClick={botData.clearEnvironmentFilter}>
                {gt`Show all environments`}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="default"
                onClick={() => {
                  prepareForNavigation();
                  void navigate({ to: "/settings/labs", hash: "bot-beta" });
                }}
              >
                {gt`Open Labs settings`}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onClose}>
              {gt`Close`}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div
            onPaste={handoffImages.handlePaste}
            {...handoffImages.dragHandlers}
            className={cn(
              "flex flex-col border-b border-border/65 transition-colors",
              handoffImages.isDragOver && "bg-accent/35 ring-1 ring-inset ring-ring",
            )}
          >
            <div className="flex items-center gap-2.5 px-4 py-3">
              {!isCompanion ? (
                <BotPetIcon
                  petStyle={dispatchTarget?.effectivePetStyle}
                  environmentId={dispatchTarget?.environmentId}
                  visualState={botData.visualState}
                  iconClassName="size-4"
                />
              ) : null}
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
                className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
              />
              {canSubmitCommand ? (
                <Button
                  size="xs"
                  variant="default"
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
              {!isCompanion ? (
                <>
                  <Button size="xs" variant="ghost" onClick={openBrief}>
                    {gt`Open brief`}
                    <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={onClose}
                    aria-label={gt`Close floating panel`}
                  >
                    <Kbd variant="subtle">Esc</Kbd>
                  </Button>
                </>
              ) : null}
            </div>
            <BotHandoffImageStrip
              images={handoffImages.images}
              preparingCount={handoffImages.preparingCount}
              onRemove={handoffImages.removeImage}
              className="px-4 pb-3"
            />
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
                      petStyle={dispatchTarget?.effectivePetStyle}
                      environmentId={dispatchTarget?.environmentId}
                      visualState={celebrating ? "celebrate" : botData.visualState}
                      animated
                      interactive
                      iconClassName="size-9"
                      spriteIconClassName="size-14"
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
                      const meta = resolveBotInboxItemMetadata({
                        environmentId: entry.scopedItem.environmentId,
                        targetThreadId: entry.scopedItem.item.targetThreadId,
                        deliveryProjectId: entry.scopedItem.item.delivery?.projectId,
                        visibleThreads,
                        projects,
                      });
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
                          onBeforeNavigate={prepareForNavigation}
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
                      const statusLabel = formatBotSupervisedThreadStatusLabel(row.status, gt);
                      const timeLabel = formatRelativeTimeLabel(row.updatedAt, undefined, m);
                      return (
                        <li
                          key={row.key}
                          className="flex items-center gap-2 rounded-xl px-3 py-2.5 transition-colors hover:bg-muted/55"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              prepareForNavigation();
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
                                  BOT_ACTIVE_ROW_DOT_CLASS[row.status],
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
                onBeforeNavigate={prepareForNavigation}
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
  onBeforeNavigate,
}: {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly primaryTarget: BotEnvironmentOverviewEntry;
  readonly showEnvironmentLabel: boolean;
  readonly onBeforeNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();

  const quickLinks = [
    {
      id: "scheduled-tasks",
      label: gt`Scheduled tasks`,
      icon: CalendarClockIcon,
      onClick: () => {
        onBeforeNavigate();
        void navigate({ to: "/settings/scheduled-tasks" });
      },
    },
    {
      id: "wechat",
      label: gt`WeChat & channels`,
      icon: MessageCircleIcon,
      onClick: () => {
        onBeforeNavigate();
        void navigate({ to: "/settings/access" });
      },
    },
    {
      id: "watchdog",
      label: gt`Watchdog diagnostics`,
      icon: ActivityIcon,
      onClick: () => {
        onBeforeNavigate();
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
        onBeforeNavigate();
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
            onBeforeNavigate={onBeforeNavigate}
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
  onBeforeNavigate,
}: {
  readonly target: BotEnvironmentOverviewEntry;
  readonly showEnvironmentLabel: boolean;
  readonly onBeforeNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const brain = useBotBrainMachineState(target, MAX_MEMORY_PREVIEW_ITEMS);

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
              {brain.enabledTasksCount > 0
                ? ` · ${gt`${plural(
                    { count: brain.enabledTasksCount },
                    {
                      one: part`${{ count: brain.enabledTasksCount }} task`,
                      other: part`${{ count: brain.enabledTasksCount }} tasks`,
                    },
                  )}`}`
                : ""}
            </span>
          ) : null}
        </div>

        <div className="flex flex-col divide-y divide-border/50">
          <BotAutonomyBoundaryRows
            target={target}
            canUpdateSettings={brain.canUpdateSettings}
            saving={brain.saving}
            onPatch={brain.patchSetting}
            density="compact"
          />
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
              onBeforeNavigate();
              void navigate({ to: "/bot", search: { env: target.environmentId } });
            }}
          >
            {gt`Open in brief`}
            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
          </Button>
        </div>
        <BotMemoryPreviewList
          loading={brain.memoryLoading}
          entries={brain.previewEntries}
          density="compact"
        />
      </section>
    </div>
  );
}
