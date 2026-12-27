import { useAtomValue } from "@effect/atom-react";
import {
  formatBotInboxSummary,
  parseBotMemoryEntries,
  resolveBotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import { partitionBotLedgerItems } from "@t3tools/client-runtime/bot-ledger";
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
  type ThreadPullRequestLink,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { wechatStatusMessages } from "@t3tools/shared/wechat";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BookOpenIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownLeftIcon,
  EllipsisIcon,
  GitBranchIcon,
  LayersIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  SettingsIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { selectBotSupervisedThreads } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import { cn } from "../../lib/utils";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import { BotMemoryInstructionsPanel } from "./BotMemoryInstructionsPanel";
import { BotPetIcon } from "./BotPetIcon";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import {
  useAllEnvironmentsBotData,
  type BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";
import {
  buildDecisionStreamEntries,
  useMultiEnvBotInboxActions,
} from "./useMultiEnvBotInboxActions";

const MAX_MEMORY_PREVIEW = 4;
const MAX_VISIBLE_DELIVERIES = 6;
const MAX_VISIBLE_TODOS = 6;

const workItemsByEnvironmentIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyMap<EnvironmentId, readonly WorkItemSummary[]> => {
    const map = new Map<EnvironmentId, readonly WorkItemSummary[]>();
    for (const environmentId of ids) {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      if (config?.workItems !== true) continue;
      const result = get(serverEnvironment.workItemsLive({ environmentId, input: { limit: 50 } }));
      const items = AsyncResult.getOrElse(result, () => null)?.items;
      if (items !== undefined) {
        map.set(environmentId, items);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`web-bot:brief-work-items:${idsKey}`));
});

interface BriefActiveThreadRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly branch: string | null;
  readonly status: "attention" | "failed" | "running" | "idle";
  readonly updatedAt: string;
  readonly pullRequests: readonly ThreadPullRequestLink[];
  readonly laneThreadId: ThreadId | null;
  readonly laneExists: boolean;
}

const BRIEF_ROW_STATUS_RANK: Readonly<Record<BriefActiveThreadRow["status"], number>> = {
  attention: 0,
  failed: 1,
  running: 2,
  idle: 3,
};

const BRIEF_ROW_DOT_CLASS: Readonly<Record<BriefActiveThreadRow["status"], string>> = {
  attention: "bg-warning",
  failed: "bg-destructive",
  running: "bg-info",
  idle: "bg-muted-foreground/45",
};

function formatPullRequestPill(
  pr: ThreadPullRequestLink,
  resolve: ReturnType<typeof useMessages>,
): string {
  const snapshot = pr.snapshot;
  if (snapshot === null) return resolve(msg`PR #${{ number: pr.number }}`);
  if (snapshot.state === "merged") return resolve(msg`PR #${{ number: pr.number }} · Merged`);
  if (snapshot.state === "closed") return resolve(msg`PR #${{ number: pr.number }} · Closed`);
  return snapshot.isDraft
    ? resolve(msg`PR #${{ number: pr.number }} · Draft`)
    : resolve(msg`PR #${{ number: pr.number }} · Open`);
}

function formatEditorialDate(nowMs: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      month: "long",
      day: "numeric",
    }).format(new Date(nowMs));
  } catch {
    return new Date(nowMs).toDateString();
  }
}

export interface BotBriefViewProps {
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly onOpenRouter: (environmentId: EnvironmentId) => void;
  readonly onOpenReview: (environmentId: EnvironmentId, itemId?: string) => void;
  readonly onOpenWatchdog: (environmentId: EnvironmentId) => void;
  readonly onOpenLedger: (environmentId: EnvironmentId) => void;
  readonly onOpenLane: (environmentId: EnvironmentId, laneThreadId: ThreadId) => void;
}

export function BotBriefView({
  preferredEnvironmentId,
  onOpenRouter,
  onOpenReview,
  onOpenWatchdog,
  onOpenLedger,
  onOpenLane,
}: BotBriefViewProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const nowMs = Date.parse(useNowMinute());

  const visibleThreads = useQuietThreadShells();
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();

  const [filterEnvironmentId, setFilterEnvironmentId] = useState<EnvironmentId | null>(null);
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(
    preferredEnvironmentId,
  );
  const [handoffDraft, setHandoffDraft] = useState("");
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [memoryEnvironmentId, setMemoryEnvironmentId] = useState<EnvironmentId | null>(null);
  const [celebrating, setCelebrating] = useState(false);
  const celebrateTimerRef = useRef<number | null>(null);

  const botData = useAllEnvironmentsBotData({
    preferredEnvironmentId: filterEnvironmentId ?? handoffEnvironmentId ?? preferredEnvironmentId,
    celebrating,
  });

  const validFilterEnvId =
    filterEnvironmentId !== null &&
    botData.targets.some((target) => target.environmentId === filterEnvironmentId)
      ? filterEnvironmentId
      : null;

  const filteredTargets =
    validFilterEnvId !== null
      ? botData.targets.filter((target) => target.environmentId === validFilterEnvId)
      : botData.targets;

  const dispatchTarget: BotEnvironmentOverviewEntry | null =
    (validFilterEnvId !== null
      ? botData.targets.find((target) => target.environmentId === validFilterEnvId)
      : handoffEnvironmentId !== null
        ? botData.targets.find((target) => target.environmentId === handoffEnvironmentId)
        : undefined) ??
    botData.activeTarget ??
    botData.targets[0] ??
    null;

  const environmentIds = botData.targets.map((target) => target.environmentId);
  const sortedEnvIdsKey = environmentIdsKey([...new Set(environmentIds)].toSorted());
  const workItemsByEnvironment = useAtomValue(workItemsByEnvironmentIdsAtom(sortedEnvIdsKey));

  const filteredNeedsYou =
    validFilterEnvId !== null
      ? botData.aggregated.needsYou.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.needsYou;

  const filteredUpdates =
    validFilterEnvId !== null
      ? botData.aggregated.updates.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.updates;

  const actions = useMultiEnvBotInboxActions({
    environmentIds,
    activeItems: botData.aggregated.needsYou,
    onRefreshEnvironment: botData.refreshEnvironment,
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
  const pendingCount = pendingCounter;
  const settledSessionCount = filteredReceipts.filter((receipt) => receipt.suppressPending).length;

  const existingLaneKeys = new Set<string>();
  for (const target of botData.targets) {
    for (const lane of target.overview?.lanes ?? []) {
      if (lane.laneExists) {
        existingLaneKeys.add(`${target.environmentId}:${String(lane.laneThreadId)}`);
      }
    }
  }

  // Aggregate supervised threads across all filtered environments.
  const activeThreadRows: BriefActiveThreadRow[] = [];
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
      const status: BriefActiveThreadRow["status"] =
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
        pullRequests: thread.pullRequests,
        laneThreadId: lane?.laneThreadId ?? null,
        laneExists: lane?.laneExists === true,
      });
    }
  }
  activeThreadRows.sort(
    (left, right) =>
      BRIEF_ROW_STATUS_RANK[left.status] - BRIEF_ROW_STATUS_RANK[right.status] ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );

  // Aggregate active PR deliveries and quick-handoff todos across filtered environments.
  const deliveries: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: WorkItemSummary;
  }> = [];
  const todos: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: WorkItemSummary;
  }> = [];
  for (const target of filteredTargets) {
    const items = workItemsByEnvironment.get(target.environmentId);
    if (items === undefined || items.length === 0) continue;
    const partition = partitionBotLedgerItems(items, { nowMs, includeHistory: false });
    for (const entry of partition.activeDeliveries) {
      deliveries.push({
        key: `${target.environmentId}:${entry.item.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        item: entry.item,
      });
    }
    for (const todo of partition.todos) {
      todos.push({
        key: `${target.environmentId}:${todo.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        item: todo,
      });
    }
  }
  deliveries.sort(
    (left, right) => Date.parse(right.item.updatedAt) - Date.parse(left.item.updatedAt),
  );
  todos.sort((left, right) => Date.parse(right.item.updatedAt) - Date.parse(left.item.updatedAt));

  const runningCount = activeThreadRows.filter((row) => row.status === "running").length;
  const showEnvironmentMeta = botData.targets.length > 1;
  const primaryBotName = dispatchTarget?.botName ?? botData.activeTarget?.botName ?? "Bot";
  const primaryBotIcon = dispatchTarget?.settings.botIcon ?? DEFAULT_BOT_ICON;
  const dateLabel = formatEditorialDate(nowMs, locale);

  const mastheadLead =
    pendingCount > 0 && runningCount > 0
      ? gt`Moving ${plural(
          { count: runningCount },
          {
            one: part`${{ count: runningCount }} thread`,
            other: part`${{ count: runningCount }} threads`,
          },
        )} forward, with ${plural(
          { count: pendingCount },
          {
            one: part`${{ count: pendingCount }} decision`,
            other: part`${{ count: pendingCount }} decisions`,
          },
        )} waiting for your sign-off.`
      : pendingCount > 0
        ? gt`${plural(
            { count: pendingCount },
            {
              one: part`${{ count: pendingCount }} decision waiting for your sign-off.`,
              other: part`${{ count: pendingCount }} decisions waiting for your sign-off.`,
            },
          )}`
        : settledSessionCount > 0 && runningCount > 0
          ? gt`All decisions cleared. ${plural(
              { count: runningCount },
              {
                one: part`${{ count: runningCount }} thread`,
                other: part`${{ count: runningCount }} threads`,
              },
            )} moving quietly in the background.`
          : runningCount > 0
            ? gt`Nothing needs your call. ${plural(
                { count: runningCount },
                {
                  one: part`${{ count: runningCount }} thread`,
                  other: part`${{ count: runningCount }} threads`,
                },
              )} moving quietly in the background.`
            : settledSessionCount > 0
              ? gt`All decisions cleared. ${{ name: primaryBotName }} is standing by.`
              : gt`Everything is quiet. ${{ name: primaryBotName }} is standing by.`;

  const connectedSummary =
    validFilterEnvId !== null && dispatchTarget !== null
      ? dispatchTarget.label
      : botData.targets.length > 1
        ? gt`${plural(
            { count: botData.targets.length },
            {
              one: part`${{ count: botData.targets.length }} machine connected`,
              other: part`${{ count: botData.targets.length }} machines connected`,
            },
          )}`
        : (dispatchTarget?.label ?? "");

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

  const submitHandoff = () => {
    const trimmed = handoffDraft.trim();
    if (trimmed.length === 0 || dispatchTarget === null) return;
    queueBotHandoff(dispatchTarget.environmentId, trimmed);
    setHandoffDraft("");
    onOpenRouter(dispatchTarget.environmentId);
  };

  const handleHandoffKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      if (handoffDraft.trim().length > 0 && dispatchTarget !== null) {
        event.preventDefault();
        submitHandoff();
      }
    }
  };

  const handOffTodo = (environmentId: EnvironmentId, todo: WorkItemSummary) => {
    const project =
      todo.projectId !== undefined
        ? projects.find(
            (candidate) =>
              candidate.environmentId === environmentId &&
              candidate.id === todo.projectId &&
              !candidate.isScratch,
          )
        : undefined;
    const prompt = buildBotWorkItemPrompt(
      {
        title: todo.title,
        workItemId: todo.id,
        ...(project?.title ? { projectTitle: project.title } : {}),
        intent: "implement",
      },
      m,
    );
    queueBotHandoff(environmentId, prompt);
    onOpenRouter(environmentId);
  };

  const firstPending = filteredNeedsYou[0];

  return (
    <div data-bot-brief-view className="flex h-full min-h-0 flex-col bg-background">
      <header
        className={cn(BOT_TOPBAR_ROW_CLASS, "justify-between gap-2 border-b border-border/60")}
      >
        <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          <Button type="button" size="xs" variant="ghost" onClick={() => void navigateToMainApp()}>
            <ArrowLeftIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            {gt`Back`}
          </Button>
          <span aria-hidden className="text-border">
            /
          </span>
          <span className="truncate text-sm font-semibold text-foreground">{primaryBotName}</span>

          {botData.targets.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Filter by machine`}
              className="hidden items-center gap-1 ps-1 md:flex"
            >
              <button
                type="button"
                aria-pressed={validFilterEnvId === null}
                onClick={() => setFilterEnvironmentId(null)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center rounded-full px-2.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  validFilterEnvId === null
                    ? "bg-foreground text-background"
                    : "bg-muted/70 text-muted-foreground hover:text-foreground",
                )}
              >
                {gt`All machines`}
              </button>
              {botData.targets.map((target) => {
                const envSummary = botData.aggregated.byEnvironment.get(target.environmentId);
                const selected = validFilterEnvId === target.environmentId;
                return (
                  <button
                    key={target.environmentId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "inline-flex h-6 max-w-36 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected
                        ? "bg-foreground text-background"
                        : "bg-muted/70 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {envSummary?.hasDanger ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                    ) : (envSummary?.pendingCount ?? 0) > 0 ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                    ) : null}
                    <span data-privacy="project" className="truncate">
                      {target.label}
                    </span>
                    {(envSummary?.pendingCount ?? 0) > 0 ? (
                      <span className="tabular-nums opacity-80">{envSummary?.pendingCount}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          <div
            role="group"
            aria-label={gt`Bot view mode`}
            className="inline-flex items-center rounded-lg bg-muted/65 p-0.5"
          >
            <button
              type="button"
              aria-current="page"
              className="inline-flex h-6 cursor-default items-center rounded-md bg-background px-2.5 text-xs font-medium text-foreground shadow-2xs"
            >
              {gt`Brief`}
            </button>
            <button
              type="button"
              disabled={dispatchTarget === null}
              onClick={() => {
                if (dispatchTarget !== null) onOpenRouter(dispatchTarget.environmentId);
              }}
              className="inline-flex h-6 cursor-pointer items-center rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              {gt`Chat`}
            </button>
          </div>

          {dispatchTarget !== null ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-bot-brief-overflow
                    aria-label={gt`More Bot options`}
                  />
                }
              >
                <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  onClick={() => {
                    if (dispatchTarget !== null) {
                      setMemoryEnvironmentId(dispatchTarget.environmentId);
                    }
                  }}
                >
                  <BookOpenIcon aria-hidden strokeWidth={1.5} />
                  {gt`Memory & instructions`}
                </MenuItem>
                <MenuItem onClick={() => onOpenLedger(dispatchTarget.environmentId)}>
                  <LayersIcon aria-hidden strokeWidth={1.5} />
                  {gt`Delivery ledger`}
                </MenuItem>
                <MenuItem onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}>
                  <CalendarClockIcon aria-hidden strokeWidth={1.5} />
                  {gt`Scheduled tasks`}
                </MenuItem>
                <MenuItem onClick={() => void navigate({ to: "/settings/access" })}>
                  <MessageCircleIcon aria-hidden strokeWidth={1.5} />
                  {gt`WeChat & channels`}
                </MenuItem>
                <MenuItem onClick={() => onOpenWatchdog(dispatchTarget.environmentId)}>
                  <ActivityIcon aria-hidden strokeWidth={1.5} />
                  {gt`Watchdog diagnostics`}
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={() => void navigate({ to: "/settings/bot" })}>
                  <SettingsIcon aria-hidden strokeWidth={1.5} />
                  {gt`Bot settings`}
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <main className="mx-auto flex w-full max-w-[680px] flex-col gap-10 px-6 py-8 sm:px-8 sm:py-10">
          {botData.targets.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Filter by machine`}
              className="flex flex-wrap items-center gap-1.5 md:hidden"
            >
              <button
                type="button"
                aria-pressed={validFilterEnvId === null}
                onClick={() => setFilterEnvironmentId(null)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center rounded-full px-2.5 text-2xs font-medium transition-colors",
                  validFilterEnvId === null
                    ? "bg-foreground text-background"
                    : "bg-muted/70 text-muted-foreground hover:text-foreground",
                )}
              >
                {gt`All machines`}
              </button>
              {botData.targets.map((target) => {
                const selected = validFilterEnvId === target.environmentId;
                return (
                  <button
                    key={target.environmentId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "inline-flex h-6 max-w-36 cursor-pointer items-center rounded-full px-2.5 text-2xs font-medium transition-colors",
                      selected
                        ? "bg-foreground text-background"
                        : "bg-muted/70 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span data-privacy="project" className="truncate">
                      {target.label}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <section
            aria-label={gt`Daily brief overview`}
            className="flex items-start justify-between gap-6"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>{dateLabel}</span>
                {connectedSummary !== "" ? (
                  <>
                    <span aria-hidden>·</span>
                    <span
                      data-privacy={
                        validFilterEnvId !== null || botData.targets.length === 1
                          ? "project"
                          : undefined
                      }
                    >
                      {connectedSummary}
                    </span>
                  </>
                ) : null}
              </div>
              <h1 className="text-xl font-semibold tracking-tight leading-snug text-foreground sm:text-2xl">
                {mastheadLead}
              </h1>
            </div>
            <div className="shrink-0 pt-1">
              <BotPetIcon
                icon={primaryBotIcon}
                petStyle={dispatchTarget?.effectivePetStyle}
                environmentId={dispatchTarget?.environmentId}
                visualState={botData.visualState}
                iconClassName="size-10"
              />
            </div>
          </section>

          <section
            aria-labelledby="bot-brief-decisions-heading"
            className="flex flex-col gap-3 border-t border-border/60 pt-7"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-xs tabular-nums text-muted-foreground">01</span>
                <h2
                  id="bot-brief-decisions-heading"
                  className="text-sm font-semibold text-foreground"
                >
                  {gt`Needs your call now`}
                </h2>
                {pendingCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    {pendingCount}
                  </Badge>
                ) : null}
              </div>
              {firstPending !== undefined && pendingCount > 1 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenReview(firstPending.environmentId, firstPending.item.id)}
                >
                  {gt`Focus review`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              ) : null}
            </div>

            {indexedDecisionEntries.length === 0 &&
            filteredTargets.some((target) => target.loading) ? (
              <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                <Spinner size="xs" />
                <span>{gt`Loading decisions…`}</span>
              </p>
            ) : indexedDecisionEntries.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">
                {gt`All caught up: no approvals, questions, or blockers waiting right now.`}
              </p>
            ) : (
              <div className="flex flex-col">
                {indexedDecisionEntries.map(({ entry, displayIndex }) => {
                  if (entry.kind === "settled") {
                    return (
                      <BotSettledReceiptRow
                        key={entry.key}
                        receipt={entry.receipt}
                        showEnvironment={showEnvironmentMeta}
                        density="editorial"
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
                      density="editorial"
                      inlineReceipt={entry.receipt}
                    />
                  );
                })}
              </div>
            )}

            {filteredUpdates.length > 0 ? (
              <div className="pt-2">
                <button
                  type="button"
                  aria-expanded={updatesOpen}
                  onClick={() => setUpdatesOpen((value) => !value)}
                  className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ChevronDownIcon
                    aria-hidden
                    strokeWidth={1.5}
                    className={cn("size-3.5 transition-transform", !updatesOpen && "-rotate-90")}
                  />
                  <span>{gt`Recent updates (${{ count: filteredUpdates.length }})`}</span>
                </button>
                {updatesOpen ? (
                  <ul className="m-0 mt-2 flex list-none flex-col divide-y divide-border/45 p-0">
                    {filteredUpdates.map((scopedGroup) => {
                      const busy = actions.busyGroupKeys.has(scopedGroup.key);
                      const canDismiss = actions.permissionsFor(
                        scopedGroup.environmentId,
                      ).canDismiss;
                      const first = scopedGroup.group.items[0];
                      const summary = first === undefined ? "" : formatBotInboxSummary(first, m);
                      return (
                        <li
                          key={scopedGroup.key}
                          className="flex items-start justify-between gap-3 py-2.5"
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
                            <span className="flex items-center gap-2">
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
                                className="truncate text-xs text-muted-foreground"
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
          </section>

          <section
            aria-labelledby="bot-brief-progress-heading"
            className="flex flex-col gap-5 border-t border-border/60 pt-7"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-xs tabular-nums text-muted-foreground">02</span>
                <h2
                  id="bot-brief-progress-heading"
                  className="text-sm font-semibold text-foreground"
                >
                  {gt`Background progress`}
                </h2>
              </div>
              {dispatchTarget !== null ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenLedger(dispatchTarget.environmentId)}
                >
                  {gt`Delivery ledger`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              ) : null}
            </div>

            {activeThreadRows.length === 0 && deliveries.length === 0 && todos.length === 0 ? (
              <p className="py-1 text-sm text-muted-foreground">
                {gt`No supervised threads, active deliveries, or queued todos right now.`}
              </p>
            ) : (
              <div className="flex flex-col gap-6">
                {activeThreadRows.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                      {gt`Supervised threads`}
                    </h3>
                    <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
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
                          <li key={row.key} className="flex items-center gap-3 py-3">
                            <button
                              type="button"
                              onClick={() =>
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: buildThreadRouteParams(
                                    scopeThreadRef(row.environmentId, row.threadId),
                                  ),
                                })
                              }
                              className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              <div className="flex items-center gap-2">
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    BRIEF_ROW_DOT_CLASS[row.status],
                                  )}
                                />
                                <span
                                  data-privacy="title"
                                  className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                                >
                                  {row.title}
                                </span>
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  {statusLabel}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-xs text-muted-foreground">
                                {showEnvironmentMeta ? (
                                  <>
                                    <span data-privacy="project" className="font-medium">
                                      {row.environmentLabel}
                                    </span>
                                    <span aria-hidden>·</span>
                                  </>
                                ) : null}
                                {row.projectTitle !== null ? (
                                  <span data-privacy="project" className="truncate">
                                    {row.projectTitle}
                                  </span>
                                ) : null}
                                {row.branch !== null ? (
                                  <span className="inline-flex items-center gap-1 font-mono text-2xs">
                                    <GitBranchIcon
                                      aria-hidden
                                      strokeWidth={1.5}
                                      className="size-3 shrink-0"
                                    />
                                    <span
                                      data-privacy={
                                        isSensitiveBranchName(row.branch) ? "title" : undefined
                                      }
                                      className="max-w-44 truncate"
                                    >
                                      {row.branch}
                                    </span>
                                  </span>
                                ) : null}
                                {row.pullRequests.slice(0, 2).map((pr) => (
                                  <Badge
                                    key={pr.url}
                                    variant={
                                      pr.snapshot?.state === "merged" ? "success" : "secondary"
                                    }
                                    size="sm"
                                    data-privacy="title"
                                  >
                                    {formatPullRequestPill(pr, m)}
                                  </Badge>
                                ))}
                                {timeLabel !== "" ? (
                                  <span className="ml-auto shrink-0 text-2xs tabular-nums">
                                    {timeLabel}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                            {row.laneExists && row.laneThreadId !== null ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => onOpenLane(row.environmentId, row.laneThreadId!)}
                              >
                                {gt`Supervision`}
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {deliveries.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                      {gt`Pull request deliveries`}
                    </h3>
                    <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
                      {deliveries.slice(0, MAX_VISIBLE_DELIVERIES).map((entry) => {
                        const summary = entry.item.deliverySummary;
                        const issue = entry.item.issue;
                        const trackerLabel =
                          issue?.provider === "meituan"
                            ? "ONES"
                            : issue?.provider === "github"
                              ? "GitHub"
                              : null;
                        return (
                          <li key={entry.key} className="py-2.5">
                            <button
                              type="button"
                              onClick={() =>
                                void navigate({
                                  to: "/bot",
                                  search: {
                                    env: entry.environmentId,
                                    view: "ledger",
                                    workItemId: entry.item.id,
                                  },
                                })
                              }
                              className="flex w-full cursor-pointer items-center justify-between gap-3 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span
                                  data-privacy="title"
                                  className="truncate text-sm font-medium text-foreground"
                                >
                                  {entry.item.title}
                                </span>
                                <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                                  {showEnvironmentMeta ? (
                                    <span data-privacy="project">{entry.environmentLabel}</span>
                                  ) : null}
                                  {trackerLabel !== null && issue !== undefined ? (
                                    <span data-privacy="title" className="font-mono text-2xs">
                                      {trackerLabel} #{issue.id}
                                    </span>
                                  ) : null}
                                  {summary !== undefined ? (
                                    <span className="tabular-nums">
                                      {gt`PR ${{ merged: summary.mergedPullRequests }}/${{ required: summary.requiredPullRequests }}`}
                                    </span>
                                  ) : null}
                                </span>
                              </div>
                              <ChevronRightIcon
                                aria-hidden
                                strokeWidth={1.5}
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {todos.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                      {gt`Ready to hand off`}
                    </h3>
                    <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
                      {todos.slice(0, MAX_VISIBLE_TODOS).map((entry) => (
                        <li
                          key={entry.key}
                          className="flex items-center justify-between gap-3 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span
                              data-privacy="title"
                              className="truncate text-sm font-medium text-foreground"
                            >
                              {entry.item.title}
                            </span>
                            {showEnvironmentMeta ? (
                              <span
                                data-privacy="project"
                                className="text-2xs text-muted-foreground"
                              >
                                {entry.environmentLabel}
                              </span>
                            ) : null}
                          </div>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => handOffTodo(entry.environmentId, entry.item)}
                          >
                            {gt`Hand off`}
                            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}
          </section>

          {filteredTargets.length > 0 ? (
            <BriefBrainSection
              targets={filteredTargets}
              showEnvironmentLabel={showEnvironmentMeta}
              onOpenMemory={(envId) => setMemoryEnvironmentId(envId)}
              onOpenWatchdog={(envId) => onOpenWatchdog(envId)}
            />
          ) : null}
        </main>
      </ScrollArea>

      {dispatchTarget !== null ? (
        <footer className="shrink-0 border-t border-border/60 bg-background px-4 py-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-[680px] items-center gap-2">
            {botData.targets.length > 1 ? (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="outline" />}>
                  <span data-privacy="project" className="max-w-28 truncate">
                    {dispatchTarget.label}
                  </span>
                  <ChevronDownIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="start">
                  {botData.targets.map((target) => (
                    <MenuItem
                      key={target.environmentId}
                      onClick={() => setHandoffEnvironmentId(target.environmentId)}
                    >
                      <span data-privacy="project">{target.label}</span>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}

            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-input bg-background px-3 py-1.5 focus-within:border-ring">
              <input
                type="text"
                value={handoffDraft}
                data-bot-brief-handoff-input
                onChange={(event) => setHandoffDraft(event.target.value)}
                onKeyDown={handleHandoffKeyDown}
                placeholder={gt`Assign a note or task to ${{ name: dispatchTarget.botName }}…`}
                aria-label={gt`Assign a task to ${{ name: dispatchTarget.botName }}`}
                className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
              />
              {handoffDraft.trim().length > 0 ? (
                <Button size="xs" variant="default" onClick={submitHandoff}>
                  <CornerDownLeftIcon aria-hidden strokeWidth={1.5} />
                  {gt`Send`}
                </Button>
              ) : null}
            </div>

            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpenRouter(dispatchTarget.environmentId)}
            >
              <MessageSquareIcon aria-hidden strokeWidth={1.5} />
              <span className="hidden sm:inline">{gt`Chat`}</span>
            </Button>
          </div>
        </footer>
      ) : null}

      {memoryEnvironmentId !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setMemoryEnvironmentId(null);
          }}
        >
          <DialogPopup>
            <DialogTitle className="sr-only">{gt`Memory & instructions`}</DialogTitle>
            <DialogPanel>
              <BotMemoryInstructionsPanel environmentId={memoryEnvironmentId} />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}

function BriefBrainSection({
  targets,
  showEnvironmentLabel,
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly showEnvironmentLabel: boolean;
  readonly onOpenMemory: (environmentId: EnvironmentId) => void;
  readonly onOpenWatchdog: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const isMultiMachine = targets.length > 1;
  return (
    <section
      aria-labelledby="bot-brief-brain-heading"
      className="flex flex-col gap-5 border-t border-border/60 pt-7 pb-4"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-xs tabular-nums text-muted-foreground">03</span>
          <h2 id="bot-brief-brain-heading" className="text-sm font-semibold text-foreground">
            {gt`Brain & autonomy boundaries`}
          </h2>
        </div>
        {isMultiMachine ? (
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: targets.length },
              {
                one: part`${{ count: targets.length }} machine`,
                other: part`${{ count: targets.length }} machines`,
              },
            )}`}
          </span>
        ) : showEnvironmentLabel && targets[0] !== undefined ? (
          <span data-privacy="project" className="text-xs text-muted-foreground">
            {targets[0].label}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-6">
        {targets.map((target) => (
          <BriefBrainMachinePanel
            key={target.environmentId}
            target={target}
            showMachineHeader={isMultiMachine}
            onOpenMemory={() => onOpenMemory(target.environmentId)}
            onOpenWatchdog={() => onOpenWatchdog(target.environmentId)}
          />
        ))}
      </div>
    </section>
  );
}

function BriefBrainMachinePanel({
  target,
  showMachineHeader,
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly target: BotEnvironmentOverviewEntry;
  readonly showMachineHeader: boolean;
  readonly onOpenMemory: () => void;
  readonly onOpenWatchdog: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const navigate = useNavigate();

  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(target.environmentId),
  );
  const canReadWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(target.environmentId),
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
  const wechatQuery = useEnvironmentQuery(
    canReadWechat
      ? serverEnvironment.wechat({ environmentId: target.environmentId, input: {} })
      : null,
  );

  const [savingField, setSavingField] = useState<string | null>(null);

  const memoryEntries = parseBotMemoryEntries(memoryQuery.data?.content ?? "");
  const entryCounts = new Map<string, number>();
  const previewEntries = memoryEntries.slice(0, MAX_MEMORY_PREVIEW).map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
  const enabledTasksCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.enabled,
  ).length;
  const wechatState = wechatQuery.data;
  const wechatLabel = wechatState
    ? t(wechatStatusMessages[wechatState.status])
    : canReadWechat && wechatQuery.isPending
      ? gt`Checking…`
      : gt`Manage`;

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
    <div
      className={cn(
        "flex flex-col",
        showMachineHeader && "rounded-xl border border-border/60 bg-muted/15 px-4 py-1",
      )}
    >
      {showMachineHeader ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/50 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <BotPetIcon
              petStyle={target.effectivePetStyle}
              environmentId={target.environmentId}
              iconClassName="size-4"
            />
            <span data-privacy="project" className="truncate text-xs font-semibold text-foreground">
              {target.label}
            </span>
          </div>
          <span className="truncate text-2xs text-muted-foreground">{target.botName}</span>
        </div>
      ) : null}

      <div className="flex flex-col divide-y divide-border/50">
        <div className="flex items-center justify-between gap-4 py-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">
              {target.settings.botGlobalSupervision
                ? gt`Supervise all active threads`
                : gt`Only threads I @-mention`}
            </span>
            <span className="text-xs text-muted-foreground">
              {gt`Sentinel scope for ${{ name: target.botName }} on this machine.`}
            </span>
          </div>
          <Switch
            size="sm"
            checked={target.settings.botGlobalSupervision}
            disabled={!canUpdateSettings || savingField !== null}
            aria-label={gt`Supervise all active threads`}
            onCheckedChange={(checked) =>
              void patchSetting("botGlobalSupervision", {
                botGlobalSupervision: Boolean(checked),
              })
            }
          />
        </div>

        <div className="flex items-center justify-between gap-4 py-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">
              {target.settings.botAutoRemediate ? gt`Auto-remediate on` : gt`Ask before fixing`}
            </span>
            <span className="text-xs text-muted-foreground">
              {gt`Automatically recover stalled runs within safe retry limits.`}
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

        <div className="flex items-center justify-between gap-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheckIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="text-sm font-medium text-foreground">{gt`Command execution`}</span>
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">
            {gt`Always requires your approval`}
          </span>
        </div>

        <div className="flex flex-col gap-2.5 py-3">
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-sm font-medium text-foreground">
              <BookOpenIcon
                aria-hidden
                strokeWidth={1.5}
                className="size-4 shrink-0 text-muted-foreground"
              />
              {gt`MEMORY.md`}
            </span>
            <Button size="xs" variant="ghost" onClick={onOpenMemory}>
              {gt`View & edit`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          </div>
          {memoryQuery.isPending && memoryQuery.data === null ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner size="xs" />
              {gt`Loading memory…`}
            </p>
          ) : previewEntries.length > 0 ? (
            <ol className="m-0 flex list-none flex-col gap-1.5 ps-6 p-0 text-xs leading-relaxed text-muted-foreground">
              {previewEntries.map((entry) => (
                <li key={entry.key} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-1">
                  <span className="font-mono text-2xs tabular-nums text-muted-foreground/70">
                    {String(entry.number).padStart(2, "0")}
                  </span>
                  <span data-privacy="message" className="min-w-0 break-words text-foreground/85">
                    {entry.text}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="ps-6 text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
          )}
        </div>

        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <CalendarClockIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`Scheduled tasks`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {enabledTasksCount > 0
                ? gt`${plural(
                    { count: enabledTasksCount },
                    {
                      one: part`${{ count: enabledTasksCount }} active`,
                      other: part`${{ count: enabledTasksCount }} active`,
                    },
                  )}`
                : gt`None active`}
            </span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/access" })}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <MessageCircleIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`WeChat & channels`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>{wechatLabel}</span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenWatchdog}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ActivityIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`Watchdog diagnostics`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>
              {target.settings.botWatchdogSemanticInspection
                ? gt`Semantic check on`
                : gt`Basic check`}
            </span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>
      </div>
    </div>
  );
}
