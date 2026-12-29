import { useAtomValue } from "@effect/atom-react";
import {
  botLedgerItemDisplayStatus,
  partitionBotLedgerItems,
  type BotLedgerDelivery,
  type BotLedgerDisplayStatus,
} from "@t3tools/client-runtime/bot-ledger";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  IssueTrackerKind,
  effectiveBotName,
  isMeituanServiceEnabled,
  type DeliverySummary,
  type EnvironmentId,
  type IssueProvider,
  type ProjectId,
  type WorkItemId,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HistoryIcon,
  ListTodoIcon,
  PlusIcon,
  RefreshCwIcon,
  RocketIcon,
  ServerIcon,
  type LucideIcon,
  XIcon,
} from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePanelCopyReferenceShortcut } from "../../hooks/useActiveCopyReferenceTarget";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";

import { filterNonBotProjects } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
import {
  resolveBotLedgerIssueUrlTarget,
  resolveDetailEnvironmentId,
} from "../../lib/botLedgerRoute";
import { cn, randomUUID } from "../../lib/utils";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import {
  isUnscopedLinearIssue,
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../../rightPanelStore";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequirementCreateMenu } from "../requirements/RequirementBoardActions";
import { IssueCreateDialog, TrackerCreateDialog } from "../requirements/IssueCreateDialog";
import { isRequirementTracker, requirementSelection } from "../requirements/requirementPanelSearch";
import { IssueDetailPanel } from "../requirements/IssueDetailPanel";
import { IssueDetailPanel as TrackerIssueDetailPanel } from "../issue/IssueDetailPanel";
import {
  DELIVERY_PROGRESS_LABELS,
  canManageMeituanRelease,
  shortCommitSha,
  type TrackerCreateTarget,
} from "@t3tools/client-runtime/work-item";
import { PullRequestDetailPanel } from "../pullRequest/PullRequestDetailPanel";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestMarkdownPanelContext } from "../pullRequest/PullRequestMarkdown";
import { RightPanelTabs } from "../RightPanelTabs";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkItemDetailPanel } from "../work-items/WorkItemsPage";
import { BOT_TOPBAR_WRAP_CLASS } from "./botTopbar";
import type { BotSearch, BotSearchPatch } from "../../routes/_chat.bot";
import type { RequirementsSearch } from "../../routes/_chat.requirements";

const TrackerIssuesView = lazy(() =>
  import("../issue/IssuesPage").then((module) => ({ default: module.TrackerIssuesView })),
);

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();
// A stable empty list keeps the deep-link effect from re-running while the ledger is loading.
const EMPTY_ITEMS: readonly WorkItemSummary[] = [];

function isPanelSurface(
  surface: RightPanelSurface | null | undefined,
): surface is
  | Extract<RightPanelSurface, { kind: "work-item" }>
  | Extract<RightPanelSurface, { kind: "requirement-issue" }>
  | Extract<RightPanelSurface, { kind: "issue" }>
  | Extract<RightPanelSurface, { kind: "pull-request" }> {
  return (
    surface?.kind === "work-item" ||
    surface?.kind === "requirement-issue" ||
    surface?.kind === "issue" ||
    surface?.kind === "pull-request"
  );
}

function getShortcutContext() {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: true,
    isDesktop: false,
  };
}

export function BotLedgerView({
  environmentId,
  search,
  updateSearch,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly search: BotSearch;
  readonly updateSearch: (patch: BotSearchPatch) => void;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const botName = effectiveBotName(serverConfigs.get(environmentId)?.settings.botName);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const { environments: allEnvironments } = useEnvironments();
  const narrow = useMediaQuery("max-sm");
  const { active: panelAnimationsActive, durationMs } = usePanelAnimationSettings();

  const ledgerTab = search.ledgerTab ?? "ledger";
  const includeHistory = search.includeHistory === true;

  const workItemsQuery = useEnvironmentQuery(
    serverEnvironment.workItemsLive({ environmentId, input: { limit: 100 } }),
  );
  const ledgerLoading = workItemsQuery.data === null && workItemsQuery.isPending;
  const ledgerError = workItemsQuery.data === null ? workItemsQuery.error : null;
  const items = workItemsQuery.data?.items ?? EMPTY_ITEMS;
  const [nowMs] = useState(() => Date.now());
  const partition = partitionBotLedgerItems(items, { nowMs, includeHistory });

  const canCreate = useAtomValue(serverEnvironment.mutateWorkItem.permissionAtom(environmentId));
  const canConfirmScope = useAtomValue(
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
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, { reportFailure: false });
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan, {
    reportFailure: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [todoTitle, setTodoTitle] = useState("");
  const [todoProjectId, setTodoProjectId] = useState<ProjectId | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const [creatingIssue, setCreatingIssue] = useState<IssueProvider | null>(null);
  const [creatingTracker, setCreatingTracker] = useState<TrackerCreateTarget | null>(null);
  const [createMenuRequested, setCreateMenuRequested] = useState(false);
  // The command palette can land here with `create=external`; keep the picker open until the
  // reader closes it, then clear the flag so closing does not reopen it.
  const createMenuOpen = search.create === "external" || createMenuRequested;
  const onCreateMenuOpenChange = (open: boolean) => {
    setCreateMenuRequested(open);
    if (!open) updateSearch({ create: undefined });
  };

  const environmentProjects = filterNonBotProjects(projects, threadShells, serverConfigs).filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt === null,
  );
  const effectiveProjectId = todoProjectId ?? environmentProjects[0]?.id ?? null;
  const { excludedEnvironmentIds: globalExcludedEnvironmentIds } = useGlobalEnvironmentFilter(
    allEnvironments.map((environment) => environment.environmentId),
  );
  const connectedEnvironments = filterVisibleEnvironments(
    allEnvironments.filter((environment) =>
      connectedEnvironmentIds.includes(environment.environmentId),
    ),
    globalExcludedEnvironmentIds,
  );

  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, REQUIREMENTS_PANEL_REF),
  );
  const selectedSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, REQUIREMENTS_PANEL_REF),
  );
  const panelSurface = isPanelSurface(selectedSurface) ? selectedSurface : null;
  const panelOpen = rightPanelState.isOpen && panelSurface !== null;
  const presenceValue = {
    activeSurface: panelSurface,
    surfaces: rightPanelState.surfaces.filter(isPanelSurface),
  };
  const presence = usePanelPresence(
    panelOpen,
    presenceValue,
    panelAnimationsActive,
    REQUIREMENTS_PANEL_REF.threadId,
    durationMs,
  );
  const renderedSurface = presence.value?.activeSurface ?? null;
  const panelEnvironmentId =
    (renderedSurface?.environmentId as EnvironmentId | undefined) ?? environmentId;
  usePanelCopyReferenceShortcut({
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: panelEnvironmentId,
    fallbackIssueUrl: search.issueUrl,
    thread: null,
    enabled: ledgerTab !== "issues",
  });
  const panelConfig = useAtomValue(serverEnvironment.configValueAtom(panelEnvironmentId));

  const selectSurfaceInUrl = (surface: RightPanelSurface | null) =>
    updateSearch(requirementSelection(surface));
  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    useRightPanelStore.getState().closeSurfaces(
      REQUIREMENTS_PANEL_REF,
      surfaces.map(({ id }) => id),
    );
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };
  const closeSurface = (surface: RightPanelSurface) => closeSurfaces([surface]);
  // The sheet form has no chrome of its own on touch, so the header always carries an explicit
  // close control that also clears the deep-link selection from the URL.
  const closeRightPanel = () => {
    useRightPanelStore.getState().close(REQUIREMENTS_PANEL_REF);
    selectSurfaceInUrl(null);
  };
  const panelControls = (
    <div className="flex items-center gap-1 [-webkit-app-region:no-drag]">
      <Button size="icon-xs" variant="ghost" aria-label={gt`Close panel`} onClick={closeRightPanel}>
        <XIcon aria-hidden strokeWidth={1.5} />
      </Button>
    </div>
  );

  const openWorkItem = (item: WorkItemSummary) => {
    useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
      environmentId,
      workItemId: item.id,
      title: item.title,
    });
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };
  const openDeliveryIssue = (delivery: BotLedgerDelivery) => {
    const issue = delivery.item.issue;
    if (issue === undefined) return;
    useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
      environmentId,
      projectId: delivery.item.projectId as ProjectId,
      provider: issue.provider,
      scope: issue.repository,
      issueId: issue.id,
      url: issue.url,
      title: delivery.item.title,
    });
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };

  // Mirror requirements deep links: an incoming selection opens its detail surface, and an empty
  // one closes the panel left over from a previous surface.
  const detailEnvironmentId = resolveDetailEnvironmentId(search, environmentId);
  const { workItemId, issueId, issueProjectId, issueScope, pullRequest } = search;
  const issueProvider = search.issueProvider ?? search.provider ?? "meituan";
  const issueTracker = search.issueTracker;
  const unscopedIssue =
    issueId !== undefined &&
    issueProjectId !== undefined &&
    isUnscopedLinearIssue(
      issueTracker && issueScope ? issueTracker : issueProvider,
      search.issueUrl,
    );
  const structuredSelection =
    workItemId !== undefined ||
    (issueId !== undefined && issueProjectId !== undefined && !unscopedIssue) ||
    pullRequest !== undefined;

  // Structured deep links never read the loaded item list, so an open work item, issue or pull
  // request cannot re-run its effect every time the list reference changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects browser history and deep links in the shared panel
  useEffect(() => {
    const panels = useRightPanelStore.getState();
    if (workItemId !== undefined)
      panels.openWorkItem(REQUIREMENTS_PANEL_REF, {
        environmentId: detailEnvironmentId,
        workItemId,
      });
    else if (issueId !== undefined && issueProjectId !== undefined && !unscopedIssue) {
      const target = {
        environmentId: detailEnvironmentId,
        projectId: issueProjectId,
        ...(search.issueHost ? { host: search.issueHost } : {}),
        ...(search.issueUrl ? { url: search.issueUrl } : {}),
      };
      if (issueTracker && issueScope)
        panels.openIssue(REQUIREMENTS_PANEL_REF, {
          ...target,
          tracker: issueTracker,
          scope: issueScope,
          key: issueId,
        });
      else
        panels.openRequirementIssue(REQUIREMENTS_PANEL_REF, {
          ...target,
          provider: issueProvider,
          ...(issueScope ? { scope: issueScope } : {}),
          issueId,
        });
    } else if (pullRequest !== undefined)
      panels.openPullRequest(REQUIREMENTS_PANEL_REF, {
        environmentId: detailEnvironmentId,
        projectId: pullRequest.projectId,
        repository: pullRequest.repository,
        number: pullRequest.number,
        ...(pullRequest.host ? { host: pullRequest.host } : {}),
        ...(pullRequest.target ? { target: pullRequest.target } : {}),
        ...(pullRequest.url ? { url: pullRequest.url } : {}),
      });
    else if (!search.issueUrl) {
      if (selectActiveRightPanelSurface(panels.byThreadKey, REQUIREMENTS_PANEL_REF) !== null)
        panels.close(REQUIREMENTS_PANEL_REF);
    }
  }, [
    detailEnvironmentId,
    issueId,
    issueProjectId,
    issueProvider,
    issueScope,
    issueTracker,
    pullRequest,
    search.issueHost,
    search.issueUrl,
    unscopedIssue,
    workItemId,
  ]);

  // An `issueUrl`-only deep link has to resolve against the loaded items, so it gets its own
  // effect. A URL that resolves to nothing closes the stale drawer instead of leaving it behind.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves an issue URL deep link against the loaded ledger
  useEffect(() => {
    if (structuredSelection || search.issueUrl === undefined) return;
    const panels = useRightPanelStore.getState();
    // A cross-environment link must not match this environment's loaded items or wait on them.
    const sameEnvironment = detailEnvironmentId === environmentId;
    const target = resolveBotLedgerIssueUrlTarget({
      issueUrl: search.issueUrl,
      isPending: sameEnvironment ? workItemsQuery.isPending : false,
      items: sameEnvironment ? items : EMPTY_ITEMS,
      matchLoadedItems: sameEnvironment,
      issueProjectId,
      environmentId: detailEnvironmentId,
    });
    if (target === null) {
      if (selectActiveRightPanelSurface(panels.byThreadKey, REQUIREMENTS_PANEL_REF) !== null)
        panels.close(REQUIREMENTS_PANEL_REF);
      return;
    }
    if (target.kind === "wait") return;
    if (target.kind === "work-item")
      panels.openWorkItem(REQUIREMENTS_PANEL_REF, {
        environmentId: target.environmentId,
        workItemId: target.workItemId,
        title: target.title,
      });
    else
      panels.openIssue(REQUIREMENTS_PANEL_REF, {
        environmentId: target.environmentId,
        projectId: target.projectId,
        tracker: target.tracker,
        scope: target.scope,
        key: target.key,
        url: target.url,
      });
  }, [
    detailEnvironmentId,
    environmentId,
    issueProjectId,
    items,
    search.issueUrl,
    structuredSelection,
    workItemsQuery.isPending,
  ]);

  const confirmScope = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canConfirmScope || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:confirm`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not confirm the delivery scope`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const refreshDeliveryStatus = async (item: WorkItemSummary) => {
    if (!canRefreshDelivery || busyId !== null) return;
    setBusyId(`${item.id}:refresh`);
    const result = await refreshDelivery({ environmentId, input: { id: item.id as WorkItemId } });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not refresh delivery`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const createMcm = async (delivery: BotLedgerDelivery) => {
    if (busyId !== null) return;
    const activeThreadId = delivery.item.deliverySummary?.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: activeThreadId },
      });
      return;
    }
    if (!canCreateMcm) return;
    setBusyId(`${delivery.item.id}:create_mcm`);
    const result = await createMcmPlan({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      workItemsQuery.refresh();
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not create the MCM plan`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
    }
  };

  const skipRelease = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canSkipRelease || !canRefreshDelivery || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:skip_release`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(randomUUID()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    if (result._tag !== "Success") {
      setBusyId(null);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not skip release`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        });
      }
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    workItemsQuery.refresh();
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        openWorkItem(delivery.item);
        toastManager.add({
          type: "info",
          title: gt`Choose the completed ONES state`,
          description: gt`Release was skipped. Select a completed state to finish this delivery.`,
        });
      }
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult)) {
      toastManager.add({
        type: "error",
        title: gt`Could not refresh delivery`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
      });
    }
  };

  const createTodo = async () => {
    const title = todoTitle.trim();
    if (!title || effectiveProjectId === null || !canCreate || busyId !== null) return;
    setBusyId("new-todo");
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "create",
        commandId: CommandId.make(randomUUID()),
        projectId: effectiveProjectId,
        title: title.slice(0, 300),
        description: "",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      setTodoTitle("");
      workItemsQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not create the todo`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const archiveTodo = async (item: WorkItemSummary) => {
    if (!canCreate || busyId !== null) return;
    setBusyId(`${item.id}:archive`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(randomUUID()),
        id: item.id as WorkItemId,
        expectedVersion: item.version,
        archived: true,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not archive the todo`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const reopenTodo = async (item: WorkItemSummary) => {
    if (!canCreate || busyId !== null) return;
    setBusyId(`${item.id}:reopen`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(randomUUID()),
        id: item.id as WorkItemId,
        expectedVersion: item.version,
        archived: false,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not reopen the todo`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const handOffWorkItem = (item: WorkItemSummary) => {
    const projectTitle = projects.find(
      (project) => project.environmentId === environmentId && project.id === item.projectId,
    )?.title;
    const prompt = buildBotWorkItemPrompt(
      {
        title: item.title,
        workItemId: item.id,
        projectTitle,
        intent: "implement",
      },
      m,
    );
    // The Bot page drains this into whatever thread it settles on, so a stale configured thread
    // cannot swallow the prompt.
    queueBotHandoff(environmentId, prompt);
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };

  const renderedRequirementIssue =
    renderedSurface?.kind === "requirement-issue"
      ? renderedSurface
      : renderedSurface?.kind === "issue" &&
          isRequirementTracker(renderedSurface.tracker) &&
          panelConfig?.requirementIssueTrackers === true
        ? { ...renderedSurface, provider: renderedSurface.tracker, issueId: renderedSurface.key }
        : null;
  const renderedIssueProject = renderedRequirementIssue
    ? projects.find(
        (project) =>
          project.environmentId === panelEnvironmentId &&
          project.id === renderedRequirementIssue.projectId,
      )
    : undefined;

  const issuesSearch = search as unknown as RequirementsSearch;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* The ledger column is a container query context: the inline right panel squeezes it far
          below the viewport, so rows must respond to their own width, not the window's. */}
      <div
        className={cn(
          "@container/ledger flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          panelOpen ? "max-sm:hidden" : null,
        )}
      >
        <div className={cn(BOT_TOPBAR_WRAP_CLASS, "border-b border-border/60 py-2")}>
          <Button size="sm" variant="ghost" aria-label={gt`Back`} onClick={onBack}>
            <ArrowLeftIcon aria-hidden strokeWidth={1.5} />
            <span className="hidden @[480px]/ledger:inline">{gt`Back`}</span>
          </Button>
          <ToggleGroup
            aria-label={gt`Ledger view`}
            variant="segmented"
            value={[ledgerTab]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "ledger") updateSearch({ ledgerTab: undefined });
              else if (value === "issues") updateSearch({ ledgerTab: "issues" });
            }}
          >
            <Toggle value="ledger">{gt`Delivery ledger`}</Toggle>
            <Toggle value="issues">{gt`Issues`}</Toggle>
          </ToggleGroup>
          <div className="ml-auto">
            <RequirementCreateMenu
              includeLocal={false}
              environments={connectedEnvironments.filter(
                (environment) => environment.environmentId === environmentId,
              )}
              {...(search.projectId ? { projectId: search.projectId } : {})}
              createTrackerIssue={(_id, target) => setCreatingTracker(target)}
              createIssue={(_id, provider) => setCreatingIssue(provider)}
              createLocal={() => undefined}
              open={createMenuOpen}
              onOpenChange={onCreateMenuOpenChange}
            />
          </div>
        </div>

        {ledgerTab === "issues" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center p-6">
                  <Spinner />
                </div>
              }
            >
              <TrackerIssuesView
                search={issuesSearch}
                updateSearch={updateSearch}
                panelRef={REQUIREMENTS_PANEL_REF}
                renderedSurface={renderedSurface}
                fallbackEnvironmentId={environmentId}
              />
            </Suspense>
          </div>
        ) : (
          <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer
              width="expanded"
              className="min-h-full px-3 pt-4 @[540px]/ledger:px-6 @[540px]/ledger:pt-7"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="text-xl font-semibold tracking-tight @[540px]/ledger:text-2xl">
                  {gt`Requirements & deliveries`}
                </h1>
                <Button
                  size="sm"
                  variant={includeHistory ? "selected-outline" : "outline"}
                  onClick={() =>
                    updateSearch({ includeHistory: includeHistory ? undefined : true })
                  }
                >
                  <HistoryIcon aria-hidden />
                  {includeHistory
                    ? gt`Hide history`
                    : partition.hiddenHistoryCount > 0
                      ? gt`Include history (${{ count: partition.hiddenHistoryCount }})`
                      : gt`Include history`}
                </Button>
              </div>
              {ledgerLoading ? (
                <p className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  {gt`Loading ledger…`}
                </p>
              ) : ledgerError !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs"
                >
                  <span className="min-w-0 break-words text-destructive-foreground">
                    {ledgerError.trim() === "" ? gt`Could not load the ledger.` : ledgerError}
                  </span>
                  <Button size="xs" variant="outline" onClick={() => workItemsQuery.refresh()}>
                    {gt`Retry`}
                  </Button>
                </div>
              ) : (
                <LedgerBody
                  environmentId={environmentId}
                  partition={partition}
                  environmentProjects={environmentProjects}
                  effectiveProjectId={effectiveProjectId}
                  todoTitle={todoTitle}
                  canCreate={canCreate}
                  busyId={busyId}
                  showClosed={showClosed}
                  projects={projects}
                  canConfirmScope={canConfirmScope}
                  canRefreshDelivery={canRefreshDelivery}
                  canCreateMcm={canCreateMcm}
                  canSkipRelease={canSkipRelease}
                  meituanEnabled={meituanEnabled}
                  onSelectProject={setTodoProjectId}
                  onTodoTitle={setTodoTitle}
                  onCreateTodo={() => void createTodo()}
                  onArchiveTodo={(item) => void archiveTodo(item)}
                  onReopenTodo={(item) => void reopenTodo(item)}
                  botName={botName}
                  onHandOff={(item) => handOffWorkItem(item)}
                  onOpen={openWorkItem}
                  onOpenIssue={openDeliveryIssue}
                  onConfirmScope={(delivery) => void confirmScope(delivery)}
                  onRefresh={(item) => void refreshDeliveryStatus(item)}
                  onCreateMcm={(delivery) => void createMcm(delivery)}
                  onSkipRelease={(delivery) => void skipRelease(delivery)}
                  onToggleClosed={() => setShowClosed((value) => !value)}
                />
              )}
            </WorkspacePageContainer>
          </div>
        )}
      </div>

      {presence.present && renderedSurface ? (
        <RightPanelTabs
          selectionScope={scopedThreadKey(REQUIREMENTS_PANEL_REF)}
          mode={narrow ? "sheet" : "inline"}
          layoutControls={panelControls}
          open={rightPanelState.isOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContext}
          widthStorageKey="t3code:bot-ledger-panel-width"
          defaultWidth={typeof window === "undefined" ? 560 : Math.floor(window.innerWidth / 2)}
          surfaces={presence.value?.surfaces ?? []}
          environmentId={panelEnvironmentId}
          activeSurfaceId={renderedSurface.id}
          pendingSurfaceIds={EMPTY_SET}
          previewSessions={EMPTY_RECORD}
          desktopByTabId={EMPTY_RECORD}
          terminalLabelsById={EMPTY_MAP}
          onActivate={(surface) => {
            useRightPanelStore.getState().activateSurface(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(surface);
          }}
          onCloseSurface={closeSurface}
          onCloseSelectedSurfaces={closeSurfaces}
          onCloseOtherSurfaces={(surface) => {
            useRightPanelStore.getState().closeOtherSurfaces(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(surface);
          }}
          onCloseSurfacesToRight={(surface) => {
            useRightPanelStore.getState().closeSurfacesToRight(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(
              selectActiveRightPanelSurface(
                useRightPanelStore.getState().byThreadKey,
                REQUIREMENTS_PANEL_REF,
              ),
            );
          }}
          onCloseAllSurfaces={() => {
            useRightPanelStore.getState().closeAllSurfaces(REQUIREMENTS_PANEL_REF);
            selectSurfaceInUrl(null);
          }}
          onMoveSurfaces={(surfaceIds, targetId) =>
            useRightPanelStore.getState().moveSurfaces(REQUIREMENTS_PANEL_REF, surfaceIds, targetId)
          }
          onCopyFilePath={() => undefined}
          onAddBrowser={() => undefined}
          onAddBrowserInProfile={() => undefined}
          onAddTerminal={() => undefined}
          onAddDiff={() => undefined}
          onAddFiles={() => undefined}
          onAddPullRequest={() => undefined}
          onAddPullRequests={() => undefined}
          onAddDevice={() => undefined}
          browserAvailable={false}
          terminalAvailable={false}
          diffAvailable={false}
          filesAvailable={false}
          pullRequestAvailable={false}
          pullRequestsAvailable={false}
          deviceAvailable={false}
        >
          <PullRequestMarkdownPanelContext value={REQUIREMENTS_PANEL_REF}>
            {renderedSurface.kind === "work-item" ? (
              <WorkItemDetailPanel
                key={renderedSurface.id}
                embedded
                panelRef={REQUIREMENTS_PANEL_REF}
                environmentId={panelEnvironmentId}
                id={renderedSurface.workItemId as WorkItemId}
              />
            ) : renderedRequirementIssue ? (
              <IssueDetailPanel
                key={renderedSurface.id}
                embedded
                panelRef={REQUIREMENTS_PANEL_REF}
                environmentId={panelEnvironmentId}
                target={{
                  projectId: renderedRequirementIssue.projectId as ProjectId,
                  provider: renderedRequirementIssue.provider,
                  ...(renderedRequirementIssue.host ? { host: renderedRequirementIssue.host } : {}),
                  ...(renderedRequirementIssue.scope
                    ? { scope: renderedRequirementIssue.scope }
                    : {}),
                  ...("url" in renderedRequirementIssue && renderedRequirementIssue.url
                    ? { url: renderedRequirementIssue.url }
                    : {}),
                }}
                id={renderedRequirementIssue.issueId}
                cwd={renderedIssueProject?.workspaceRoot ?? ""}
                projectTitle={
                  renderedIssueProject
                    ? renderedIssueProject.isScratch
                      ? gt`No project`
                      : renderedIssueProject.title
                    : renderedRequirementIssue.projectId
                }
                changed={() => workItemsQuery.refresh()}
                onPullRequestOpened={() =>
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  )
                }
              />
            ) : renderedSurface.kind === "issue" ? (
              <TrackerIssueDetailPanel
                key={renderedSurface.id}
                environmentId={panelEnvironmentId}
                reference={{
                  projectId: renderedSurface.projectId as ProjectId,
                  tracker: renderedSurface.tracker as IssueTrackerKind,
                  ...(renderedSurface.host ? { host: renderedSurface.host } : {}),
                  scope: renderedSurface.scope,
                  key: renderedSurface.key,
                  ...(renderedSurface.url ? { url: renderedSurface.url } : {}),
                }}
                onSelectPullRequest={(reference) => {
                  useRightPanelStore.getState().openPullRequest(REQUIREMENTS_PANEL_REF, {
                    ...reference,
                    environmentId: panelEnvironmentId,
                  });
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  );
                }}
                onSelectIssue={({ host, ...reference }) => {
                  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
                    ...reference,
                    ...(host === undefined ? {} : { host }),
                    environmentId: panelEnvironmentId,
                  });
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  );
                }}
              />
            ) : renderedSurface.kind === "pull-request" ? (
              <PullRequestDetailPanel
                key={renderedSurface.id}
                getShortcutContext={getShortcutContext}
                shortcutsEnabled={panelSurface?.id === renderedSurface.id}
                environmentId={panelEnvironmentId}
                sourceUrl={renderedSurface.url}
                reference={{
                  projectId: renderedSurface.projectId as ProjectId,
                  repository: renderedSurface.repository,
                  number: renderedSurface.number,
                  ...(renderedSurface.host ? { host: renderedSurface.host } : {}),
                  ...(renderedSurface.target ? { target: renderedSurface.target } : {}),
                }}
              />
            ) : null}
          </PullRequestMarkdownPanelContext>
        </RightPanelTabs>
      ) : null}

      {creatingTracker ? (
        <TrackerCreateDialog
          environmentId={environmentId}
          target={creatingTracker}
          close={() => setCreatingTracker(null)}
          created={(issueId, _title, issueUrl) => {
            useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
              environmentId,
              projectId: creatingTracker.projectId,
              tracker: creatingTracker.provider,
              scope: creatingTracker.scope,
              ...(creatingTracker.host ? { host: creatingTracker.host } : {}),
              key: issueId,
              url: issueUrl,
            });
            setCreatingTracker(null);
            workItemsQuery.refresh();
            updateSearch(
              requirementSelection(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  REQUIREMENTS_PANEL_REF,
                ),
              ),
            );
          }}
        />
      ) : null}
      {creatingIssue ? (
        <IssueCreateDialog
          environmentId={environmentId}
          provider={creatingIssue}
          projects={environmentProjects}
          {...(search.projectId ? { initialProjectId: search.projectId } : {})}
          close={() => setCreatingIssue(null)}
          created={(issue, target) => {
            setCreatingIssue(null);
            workItemsQuery.refresh();
            useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
              environmentId,
              ...target,
              issueId: issue.id,
              url: issue.url,
              title: issue.title,
            });
            updateSearch(
              requirementSelection(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  REQUIREMENTS_PANEL_REF,
                ),
              ),
            );
          }}
        />
      ) : null}
    </div>
  );
}

const LEDGER_STATUS_LABELS: Readonly<Record<BotLedgerDisplayStatus, string | Msg>> = {
  todo: msg`To do`,
  in_progress: msg`In progress`,
  in_review: msg`In review`,
  done: msg`Done`,
  archived: msg`Archived`,
};

function LedgerCount({ count }: { readonly count: number }) {
  return (
    <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-foreground/7 px-1.5 text-xs font-medium tabular-nums text-muted-foreground">
      {count}
    </span>
  );
}

function ItemStatus({ item }: { readonly item: WorkItemSummary }) {
  const m = useMessages();
  const status = botLedgerItemDisplayStatus(item);
  const variant = {
    todo: "outline",
    in_progress: "info",
    in_review: "warning",
    done: "success",
    archived: "secondary",
  } as const;
  return <Badge variant={variant[status]}>{m(LEDGER_STATUS_LABELS[status])}</Badge>;
}

function DeliveryMetric({
  icon: Icon,
  label,
  completed,
  total,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly completed: number;
  readonly total: number;
}) {
  return (
    <div className="flex min-w-0 max-w-48 flex-1 basis-32 flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        {label}
        <span className="ml-auto font-medium tabular-nums text-foreground">
          {completed}/{total}
        </span>
      </div>
      <div aria-hidden className="h-1 overflow-hidden rounded-full bg-foreground/12">
        {total > 0 ? (
          <div
            className={cn("h-full rounded-full", completed === total ? "bg-success" : "bg-primary")}
            style={{ width: `${(completed / total) * 100}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

function DeliveryReleaseNote({ summary }: { readonly summary: DeliverySummary }) {
  const gt = useGT();
  if (summary.releaseSkipped === true) {
    return <span className="text-2xs text-muted-foreground">{gt`Release skipped`}</span>;
  }
  if (
    summary.releaseVerificationSource === "superseded_mcm" &&
    summary.supersededByPlanIds?.[0] !== undefined
  ) {
    return (
      <span className="text-2xs text-success-foreground">
        {gt`Via MCM #${{ id: summary.supersededByPlanIds[0] }}`}
      </span>
    );
  }
  if (
    summary.releaseVerificationSource === "superseded_mcm" ||
    summary.releaseVerificationSource === "plus_live_commit"
  ) {
    const sha = shortCommitSha(summary.verifiedCommitSha);
    return (
      <span className="text-2xs text-success-foreground">
        {sha !== null ? gt`Verified live (${{ sha }})` : gt`Verified live`}
      </span>
    );
  }
  return null;
}

function DeliveryRow({
  delivery,
  busy,
  confirming,
  refreshing,
  creatingMcm,
  skippingRelease,
  canConfirmScope,
  canRefreshDelivery,
  canCreateMcm,
  canSkipRelease,
  meituanEnabled,
  onOpen,
  onOpenIssue,
  onConfirmScope,
  onRefresh,
  onCreateMcm,
  onSkipRelease,
}: {
  readonly delivery: BotLedgerDelivery;
  readonly busy: boolean;
  readonly confirming: boolean;
  readonly refreshing: boolean;
  readonly creatingMcm: boolean;
  readonly skippingRelease: boolean;
  readonly canConfirmScope: boolean;
  readonly canRefreshDelivery: boolean;
  readonly canCreateMcm: boolean;
  readonly canSkipRelease: boolean;
  readonly meituanEnabled: boolean;
  readonly onOpen: () => void;
  readonly onOpenIssue: () => void;
  readonly onConfirmScope: () => void;
  readonly onRefresh: () => void;
  readonly onCreateMcm: () => void;
  readonly onSkipRelease: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const { item, track } = delivery;
  const summary = item.deliverySummary;
  const issue = item.issue;
  if (summary === undefined || issue === undefined) return null;
  const needsConfirmation = summary.progress === "needs_confirmation";
  const refreshable =
    track === "meituan" ||
    summary.error !== null ||
    summary.progress === "awaiting_release" ||
    summary.progress === "partially_released";
  const canManageRelease =
    meituanEnabled && item.status !== "done" && canManageMeituanRelease(track, summary);
  const showOpenMcm = canManageRelease && summary.activeMcmThreadId !== undefined;
  const showCreateMcm = canManageRelease && summary.activeMcmThreadId === undefined && canCreateMcm;
  const showSkipRelease = canManageRelease && canSkipRelease && canRefreshDelivery;
  const showConfirmScope = needsConfirmation && canConfirmScope;
  const stageVariant =
    summary.progress === "delivery_exception"
      ? "error"
      : needsConfirmation || summary.progress === "awaiting_plan"
        ? "warning"
        : "info";

  return (
    <article className="relative flex flex-col gap-3 rounded-xl border border-border bg-card p-3 shadow-2xs @[540px]/ledger:px-5 @[540px]/ledger:py-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 self-center">
          <Badge variant="outline">{track === "meituan" ? gt`ONES` : gt`GitHub`}</Badge>
          <span data-privacy="title" className="truncate font-mono text-xs text-muted-foreground">
            #{issue.id}
          </span>
          <Badge variant={stageVariant}>{t(DELIVERY_PROGRESS_LABELS[summary.progress])}</Badge>
          {track === "meituan" ? <DeliveryReleaseNote summary={summary} /> : null}
          {summary.error !== null ? (
            <span className="text-xs text-destructive-foreground">{gt`Needs refresh`}</span>
          ) : null}
        </div>
        <div className="z-10 flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost-muted"
            aria-label={gt`Issue`}
            title={gt`Issue`}
            onClick={onOpenIssue}
          >
            <ExternalLinkIcon aria-hidden strokeWidth={1.5} />
            <span className="hidden @[540px]/ledger:inline">{gt`Issue`}</span>
          </Button>
          {refreshable && canRefreshDelivery ? (
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt`Refresh`}
              title={gt`Refresh`}
              disabled={busy}
              onClick={onRefresh}
            >
              {refreshing ? <Spinner size="xs" /> : <RefreshCwIcon aria-hidden strokeWidth={1.5} />}
              <span className="hidden @[540px]/ledger:inline">{gt`Refresh`}</span>
            </Button>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={onOpen}
        className="group flex min-w-0 cursor-pointer items-center gap-2 rounded-md text-left text-base leading-snug font-semibold outline-none after:absolute after:inset-0 after:rounded-xl hover:text-primary focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
      >
        <span data-privacy="title" className="line-clamp-2 wrap-anywhere">
          {item.title}
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground group-hover:text-current"
        />
      </button>
      <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
        <div className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-4 @[540px]/ledger:gap-6">
          <DeliveryMetric
            icon={PullRequestGlyph.merged}
            label={gt`PRs merged`}
            completed={summary.mergedPullRequests}
            total={summary.requiredPullRequests}
          />
          {track === "meituan" ? (
            summary.changedServices === 0 ? (
              <span className="text-xs text-muted-foreground">{gt`PR-only (no MCM)`}</span>
            ) : (
              <DeliveryMetric
                icon={ServerIcon}
                label={gt`Services released`}
                completed={summary.releasedServices}
                total={summary.changedServices}
              />
            )
          ) : null}
        </div>
        {showOpenMcm || showCreateMcm || showSkipRelease || showConfirmScope ? (
          <div className="z-10 flex flex-wrap items-center gap-2">
            {showConfirmScope ? (
              <Button size="sm" disabled={busy} onClick={onConfirmScope}>
                {confirming ? <Spinner size="xs" /> : <CheckIcon aria-hidden />}
                {gt`Confirm scope`}
              </Button>
            ) : null}
            {showOpenMcm ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={onCreateMcm}>
                {gt`Open MCM session`}
              </Button>
            ) : null}
            {showCreateMcm ? (
              <Button size="sm" disabled={busy} onClick={onCreateMcm}>
                {creatingMcm ? <Spinner size="xs" /> : null}
                {gt`Create MCM`}
              </Button>
            ) : null}
            {showSkipRelease ? (
              <Button size="sm" variant="ghost-muted" disabled={busy} onClick={onSkipRelease}>
                {skippingRelease ? <Spinner size="xs" /> : null}
                {gt`Skip release & finish`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

function TodoRow({
  item,
  projectTitle,
  busy,
  archiving,
  canArchive,
  botName,
  onOpen,
  onHandOff,
  onArchive,
}: {
  readonly item: WorkItemSummary;
  readonly projectTitle: string;
  readonly busy: boolean;
  readonly archiving: boolean;
  readonly canArchive: boolean;
  readonly botName: string;
  readonly onOpen: () => void;
  readonly onHandOff: () => void;
  readonly onArchive: () => void;
}) {
  const gt = useGT();
  const handOffLabel = gt`Hand to ${{ name: botName }}`;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2.5 hover:bg-muted/30 @[540px]/ledger:px-4 @[680px]/ledger:grid-cols-[minmax(0,1fr)_auto_auto]">
      <button
        type="button"
        onClick={onOpen}
        className="col-span-2 min-w-0 cursor-pointer rounded-md text-left text-sm font-medium outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @[680px]/ledger:col-span-1"
      >
        <span data-privacy="title" className="line-clamp-2 wrap-anywhere">
          {item.title}
        </span>
      </button>
      <div className="flex min-w-0 items-center gap-2 @[680px]/ledger:max-w-56">
        <span data-privacy="project" className="truncate text-xs text-muted-foreground">
          {projectTitle}
        </span>
        <ItemStatus item={item} />
      </div>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          aria-label={handOffLabel}
          title={handOffLabel}
          disabled={busy}
          onClick={onHandOff}
        >
          <BotIcon aria-hidden strokeWidth={1.5} />
          <span className="max-w-20 truncate @[380px]/ledger:max-w-28">{handOffLabel}</span>
        </Button>
        {canArchive ? (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Archive`}
            title={gt`Archive`}
            disabled={busy}
            onClick={onArchive}
          >
            {archiving ? <Spinner size="xs" /> : <ArchiveIcon aria-hidden strokeWidth={1.5} />}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function LedgerBody({
  environmentId,
  partition,
  environmentProjects,
  effectiveProjectId,
  todoTitle,
  canCreate,
  busyId,
  showClosed,
  botName,
  projects,
  canConfirmScope,
  canRefreshDelivery,
  canCreateMcm,
  canSkipRelease,
  meituanEnabled,
  onSelectProject,
  onTodoTitle,
  onCreateTodo,
  onArchiveTodo,
  onReopenTodo,
  onHandOff,
  onOpen,
  onOpenIssue,
  onConfirmScope,
  onRefresh,
  onCreateMcm,
  onSkipRelease,
  onToggleClosed,
}: {
  readonly environmentId: EnvironmentId;
  readonly partition: ReturnType<typeof partitionBotLedgerItems>;
  readonly environmentProjects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly effectiveProjectId: ProjectId | null;
  readonly todoTitle: string;
  readonly canCreate: boolean;
  readonly busyId: string | null;
  readonly showClosed: boolean;
  readonly botName: string;
  readonly projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly title: string;
    readonly isScratch?: boolean | undefined;
  }>;
  readonly canConfirmScope: boolean;
  readonly canRefreshDelivery: boolean;
  readonly canCreateMcm: boolean;
  readonly canSkipRelease: boolean;
  readonly meituanEnabled: boolean;
  readonly onSelectProject: (projectId: ProjectId) => void;
  readonly onTodoTitle: (title: string) => void;
  readonly onCreateTodo: () => void;
  readonly onArchiveTodo: (item: WorkItemSummary) => void;
  readonly onReopenTodo: (item: WorkItemSummary) => void;
  readonly onHandOff: (item: WorkItemSummary) => void;
  readonly onOpen: (item: WorkItemSummary) => void;
  readonly onOpenIssue: (delivery: BotLedgerDelivery) => void;
  readonly onConfirmScope: (delivery: BotLedgerDelivery) => void;
  readonly onRefresh: (item: WorkItemSummary) => void;
  readonly onCreateMcm: (delivery: BotLedgerDelivery) => void;
  readonly onSkipRelease: (delivery: BotLedgerDelivery) => void;
  readonly onToggleClosed: () => void;
}) {
  const gt = useGT();
  const { activeDeliveries, todos, closedItems } = partition;
  const projectTitle = (projectId: string) => {
    const project = projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );
    if (project === undefined) return projectId;
    return project.isScratch === true ? gt`No project` : project.title;
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <RocketIcon aria-hidden className="size-4 text-primary" />
          {gt`Active deliveries`}
          <LedgerCount count={activeDeliveries.length} />
        </h2>
        {activeDeliveries.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-muted/15">
            <Empty size="compact" className="min-h-32">
              <EmptyHeader>
                <EmptyTitle>{gt`No active deliveries.`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Deliveries linked to pull requests or issues appear here while in progress.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {activeDeliveries.map((delivery) => (
              <DeliveryRow
                key={delivery.item.id}
                delivery={delivery}
                busy={busyId !== null}
                confirming={busyId === `${delivery.item.id}:confirm`}
                refreshing={busyId === `${delivery.item.id}:refresh`}
                creatingMcm={busyId === `${delivery.item.id}:create_mcm`}
                skippingRelease={busyId === `${delivery.item.id}:skip_release`}
                canConfirmScope={canConfirmScope}
                canRefreshDelivery={canRefreshDelivery}
                canCreateMcm={canCreateMcm}
                canSkipRelease={canSkipRelease}
                meituanEnabled={meituanEnabled}
                onOpen={() => onOpen(delivery.item)}
                onOpenIssue={() => onOpenIssue(delivery)}
                onConfirmScope={() => onConfirmScope(delivery)}
                onRefresh={() => onRefresh(delivery.item)}
                onCreateMcm={() => onCreateMcm(delivery)}
                onSkipRelease={() => onSkipRelease(delivery)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <ListTodoIcon aria-hidden className="size-4 text-primary" />
          {gt`Todos`}
          <LedgerCount count={todos.length} />
        </h2>
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-2xs">
          <div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-foreground/2 p-3 @[540px]/ledger:p-4">
            <Input
              aria-label={gt`Add a todo and press Enter`}
              value={todoTitle}
              disabled={!canCreate || effectiveProjectId === null}
              placeholder={
                effectiveProjectId === null
                  ? gt`Add a project to create a todo`
                  : gt`Add a todo and press Enter`
              }
              onChange={(event) => onTodoTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                onCreateTodo();
              }}
              className={cn(
                "min-w-0 flex-1",
                environmentProjects.length > 1 && "basis-full @[540px]/ledger:basis-0",
              )}
            />
            {environmentProjects.length > 1 ? (
              <div className="min-w-36 flex-1 @[540px]/ledger:w-40 @[540px]/ledger:flex-none">
                <Select
                  value={effectiveProjectId ?? ""}
                  items={environmentProjects.map((project) => ({
                    value: project.id,
                    label: project.title,
                  }))}
                  onValueChange={(value) => {
                    if (value !== null) onSelectProject(value as ProjectId);
                  }}
                >
                  <SelectTrigger aria-label={gt`Todo project`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {environmentProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <Button
              variant="outline"
              disabled={
                !canCreate ||
                effectiveProjectId === null ||
                todoTitle.trim() === "" ||
                busyId !== null
              }
              onClick={onCreateTodo}
            >
              <PlusIcon aria-hidden strokeWidth={1.5} />
              {gt`Add`}
            </Button>
          </div>
          {todos.length === 0 ? (
            <Empty size="compact" className="min-h-28">
              <EmptyHeader>
                <EmptyTitle>{gt`No open todos.`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Add a todo above to queue work or hand it to ${{ name: botName }}.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="divide-y divide-border/70">
              {todos.map((item) => (
                <TodoRow
                  key={item.id}
                  item={item}
                  projectTitle={projectTitle(item.projectId)}
                  busy={busyId !== null}
                  archiving={busyId === `${item.id}:archive`}
                  canArchive={canCreate}
                  botName={botName}
                  onOpen={() => onOpen(item)}
                  onHandOff={() => onHandOff(item)}
                  onArchive={() => onArchiveTodo(item)}
                />
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <button
          type="button"
          aria-expanded={showClosed}
          onClick={onToggleClosed}
          className="flex w-fit cursor-pointer items-center gap-2 rounded-md py-1 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {showClosed ? (
            <ChevronDownIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
          ) : (
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
          )}
          {gt`Closed & archived`}
          <LedgerCount count={closedItems.length} />
        </button>
        {showClosed ? (
          closedItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 bg-muted/15">
              <Empty size="compact" className="min-h-24">
                <EmptyHeader>
                  <EmptyTitle>{gt`Nothing closed yet.`}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            </div>
          ) : (
            <div className="divide-y divide-border/70 rounded-xl border border-border bg-card">
              {closedItems.map((item) => {
                const isTodo = item.issue === undefined && item.deliverySummary === undefined;
                return (
                  <div
                    key={item.id}
                    className="flex min-w-0 items-center gap-3 px-3 py-2.5 hover:bg-muted/30 @[540px]/ledger:px-4"
                  >
                    <button
                      type="button"
                      onClick={() => onOpen(item)}
                      className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md text-left text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span
                        data-privacy="title"
                        className="line-clamp-2 min-w-0 basis-full text-sm wrap-anywhere @[680px]/ledger:flex-1"
                      >
                        {item.title}
                      </span>
                      <span
                        data-privacy={item.issue ? "title" : "project"}
                        className="max-w-40 truncate text-xs"
                      >
                        {item.issue ? `#${item.issue.id}` : projectTitle(item.projectId)}
                      </span>
                      {item.deliverySummary !== undefined ? (
                        <DeliveryReleaseNote summary={item.deliverySummary} />
                      ) : null}
                      <ItemStatus item={item} />
                    </button>
                    {isTodo ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busyId !== null || !canCreate}
                        onClick={() => onReopenTodo(item)}
                      >
                        {busyId === `${item.id}:reopen` ? <Spinner size="xs" /> : null}
                        {gt`Reopen`}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
