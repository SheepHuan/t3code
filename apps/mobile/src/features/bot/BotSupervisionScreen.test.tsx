import { EnvironmentId, ProjectId, ThreadId, WorkItemId } from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    alert: vi.fn(),
    confirm: vi.fn(),
    refresh: vi.fn(),
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
    overview: null as unknown,
    overviewPending: false,
    overviewError: null as string | null,
    laneRead: null as unknown,
    watchdog: null as unknown,
    watchdogPending: false,
    watchdogError: null as string | null,
    projects: [] as ReadonlyArray<unknown>,
    workItems: [] as ReadonlyArray<unknown>,
    workItemsPending: false,
    workItemsError: null as string | null,
    workItemsData: undefined as unknown,
    workItemsSubscribed: false,
    threadShells: [] as ReadonlyArray<unknown>,
    serverConfigs: new Map() as ReadonlyMap<
      string,
      { readonly settings: unknown; readonly workItems?: boolean }
    >,
    onOpenThread: vi.fn(),
    appendDraft: vi.fn(),
    updateSupervision: vi.fn(async () => ({ _tag: "Success", value: {} })),
    mailbox: {} as Record<string, ReturnType<typeof vi.fn>>,
    commands: {} as Record<string, ReturnType<typeof vi.fn>>,
    canRespond: true,
    canRespondByEnv: new Map<string, boolean>(),
    botTargets: [] as ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly settings: Record<string, unknown>;
    }>,
    allConnectedOverviews: new Map<EnvironmentId, unknown>(),
    allConnectedWatchdogs: new Map<EnvironmentId, unknown>(),
    allConnectedWorkItems: new Map<EnvironmentId, ReadonlyArray<unknown>>(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div className={className} style={style as never}>
      {children}
    </div>
  ),
  TextInput: () => <input />,
  ActivityIndicator: () => <span data-testid="activity-indicator" />,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: {
      readonly expanded?: boolean;
      readonly selected?: boolean;
    };
    className?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
      className={className}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  ScrollView: ({
    children,
    refreshControl,
    className,
    nestedScrollEnabled,
  }: {
    children?: ReactNode;
    refreshControl?: ReactNode;
    className?: string;
    nestedScrollEnabled?: boolean;
  }) => (
    <div className={className} data-nested-scroll-enabled={String(nestedScrollEnabled === true)}>
      {refreshControl}
      {children}
    </div>
  ),
  RefreshControl: ({ refreshing, onRefresh }: { refreshing?: boolean; onRefresh?: () => void }) => (
    <button
      data-testid="refresh-control"
      data-refreshing={String(refreshing === true)}
      onClick={onRefresh}
    >
      refresh
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => mocks.insets,
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    data,
    renderItem,
    keyExtractor,
    ListEmptyComponent,
    ListHeaderComponent,
    ListFooterComponent,
    refreshControl,
  }: {
    data?: ReadonlyArray<unknown>;
    renderItem: (info: { readonly item: unknown; readonly index: number }) => ReactNode;
    keyExtractor?: (item: unknown) => string;
    ListEmptyComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    refreshControl?: ReactNode;
  }) => (
    <div>
      {refreshControl}
      {ListHeaderComponent}
      {(data ?? []).length > 0
        ? (data ?? []).map((item, index) => (
            <div key={keyExtractor ? keyExtractor(item) : index}>{renderItem({ item, index })}</div>
          ))
        : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    const labelEntry = (atom as { readonly label?: readonly [string, unknown] } | null | undefined)
      ?.label;
    const label = Array.isArray(labelEntry) ? labelEntry[0] : "";
    if (typeof label === "string" && label.startsWith("mobile-bot:multi-env-permissions:")) {
      const raw = label.slice("mobile-bot:multi-env-permissions:".length);
      const ids = raw === "" ? [] : raw.split("\n");
      return new Map(
        ids.map((id) => [
          id,
          {
            canAct: true,
            canDismiss: true,
            canMutateWorkItem: true,
            canRefreshDelivery: true,
            canCreateMcm: true,
            canSkipRelease: true,
            canConfirmIssueCreate: true,
            canActOnTriage: true,
            canRespondToRuntimeRequest: mocks.canRespondByEnv.has(id)
              ? (mocks.canRespondByEnv.get(id) ?? false)
              : mocks.canRespond,
            canManageSupervision: true,
          },
        ]),
      );
    }
    return true;
  },
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    className,
    numberOfLines,
  }: {
    children?: ReactNode;
    className?: string;
    numberOfLines?: number;
  }) => (
    <span className={className} data-lines={numberOfLines}>
      {children}
    </span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    value,
    placeholder,
    editable,
    onChangeText,
    onSubmitEditing,
  }: {
    accessibilityLabel?: string;
    value?: string;
    placeholder?: string;
    editable?: boolean;
    onChangeText?: (value: string) => void;
    onSubmitEditing?: () => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      disabled={editable === false}
      value={value}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSubmitEditing?.();
      }}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    tone,
    onPress,
    disabled,
    loading,
    accessibilityLabel,
  }: {
    label: ReactNode;
    tone?: string;
    onPress?: () => void;
    disabled?: boolean;
    loading?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      data-tone={tone ?? "secondary"}
      data-loading={String(loading === true)}
      aria-label={accessibilityLabel}
      disabled={disabled || loading === true}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: ReadonlyArray<{
      readonly id?: string;
      readonly title: string;
      readonly subactions?: ReadonlyArray<{ readonly id?: string; readonly title: string }>;
    }>;
    onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
    children?: ReactNode;
  }) => {
    const renderActions = (
      list: ReadonlyArray<{
        readonly id?: string;
        readonly title: string;
        readonly subactions?: ReadonlyArray<{ readonly id?: string; readonly title: string }>;
      }>,
    ) =>
      list.map((action) =>
        action.subactions?.length ? (
          <div key={action.id ?? action.title} data-menu-group={action.id}>
            <span>{action.title}</span>
            {renderActions(action.subactions)}
          </div>
        ) : (
          <button
            key={action.id ?? action.title}
            data-menu-action={action.id}
            onClick={() => onPressAction?.({ nativeEvent: { event: action.id ?? action.title } })}
          >
            {action.title}
          </button>
        ),
      );
    return (
      <div data-menu>
        {children}
        <div>{renderActions(actions)}</div>
      </div>
    );
  },
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "receipt-1" }));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  useQuietThreadShells: (enabled = true) => (enabled ? mocks.threadShells : []),
  useQuietThreadShell: () => null,
  useServerConfigs: () => mocks.serverConfigs,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (
    atom: { readonly kind?: string; readonly environmentId?: EnvironmentId } | null,
  ) => {
    if (atom?.kind === "overview") {
      const data =
        atom.environmentId !== undefined && mocks.allConnectedOverviews.has(atom.environmentId)
          ? mocks.allConnectedOverviews.get(atom.environmentId)
          : mocks.overview;
      return {
        data,
        refresh: mocks.refresh,
        isPending: mocks.overviewPending,
        error: mocks.overviewError,
      };
    }
    if (atom?.kind === "workItems") {
      mocks.workItemsSubscribed = true;
      return {
        data: mocks.workItemsData === undefined ? { items: mocks.workItems } : mocks.workItemsData,
        refresh: mocks.refresh,
        isPending: mocks.workItemsPending,
        error: mocks.workItemsError,
      };
    }
    if (atom?.kind === "laneRead") {
      return { data: mocks.laneRead, refresh: mocks.refresh, isPending: false, error: null };
    }
    if (atom?.kind === "watchdog") {
      return {
        data: mocks.watchdog,
        refresh: mocks.refresh,
        isPending: mocks.watchdogPending,
        error: mocks.watchdogError,
      };
    }
    return { data: null, refresh: mocks.refresh, isPending: false, error: null };
  },
}));
vi.mock("../../state/server", () => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    serverEnvironment: {
      ensureBot: token("ensureBot"),
      botWatchdogAction: token("watchdogAction"),
      botLaneRead: () => token("laneRead"),
      botRouterDismissInboxItem: token("dismiss"),
      botRouterDismissInboxItems: token("dismissMany"),
      mutateWorkItem: token("mutateWorkItem"),
      refreshWorkItemDelivery: token("refreshDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      updateSettings: token("updateSettings"),
      botMemory: () => token("botMemory"),
      botMemoryUpdate: token("botMemoryUpdate"),
      botRouterOverview: (args?: { readonly environmentId?: EnvironmentId }) => ({
        kind: "overview",
        environmentId: args?.environmentId,
      }),
      botWatchdogSnapshot: () => token("watchdog"),
      workItemsLive: () => token("workItems"),
    },
  };
});
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (environmentId?: string) =>
    environmentId !== undefined && mocks.canRespondByEnv.has(environmentId)
      ? (mocks.canRespondByEnv.get(environmentId) ?? false)
      : mocks.canRespond,
  readEnvironmentScope: (environmentId: string) =>
    mocks.canRespondByEnv.has(environmentId)
      ? (mocks.canRespondByEnv.get(environmentId) ?? false)
      : mocks.canRespond,
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    respondToApproval: { kind: "respondApproval" },
    respondToUserInput: { kind: "respondUserInput" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) => {
    const kind = resource.kind ?? "";
    return mocks.commands[kind] ?? mocks.mailbox[kind] ?? vi.fn(async () => ({ _tag: "Success" }));
  },
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- records todo prompts sent to the composer draft store in this mocked harness.
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: mocks.appendDraft,
  getComposerDraftSnapshot: () => ({ text: "" }),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- isolates the serialized supervision updater inside this mocked harness.
vi.mock("./botSupervisionUpdates", () => ({
  updateMobileBotSupervision: (...args: unknown[]) =>
    (mocks.updateSupervision as (...args: unknown[]) => unknown)(...args),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- supplies multi-machine bot targets and connected snapshots inside this mocked harness.
vi.mock("../../state/bot", () => ({
  useActiveBotTargets: () => mocks.botTargets,
  useAllConnectedBotOverviews: () => mocks.allConnectedOverviews,
  useAllConnectedBotWatchdogs: (enabled = true) =>
    enabled ? mocks.allConnectedWatchdogs : new Map(),
  useAllConnectedBotWorkItems: (enabled = true) =>
    enabled ? mocks.allConnectedWorkItems : new Map(),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- mocks native EnvironmentMachineSymbol in this jsdom test harness.
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: ({ kind }: { readonly kind: string }) => <i data-machine-kind={kind} />,
}));

import { InspectorSheetContext } from "../layout/inspector-sheet-context";
import { BotMissionInspector, type BotMissionTab } from "./BotMissionInspector";

const ENV = EnvironmentId.make("env:1");
const PROJECT = ProjectId.make("proj:1");
const OTHER_PROJECT = ProjectId.make("proj:2");
const THREAD = ThreadId.make("thread:1");
const LANE = ThreadId.make("bot:lane:thread:1");

const approvalKey = {
  requestId: "request-approval" as never,
};

const triageItem = {
  id: "triage:1",
  kind: "triage_proposal" as const,
  targetThreadId: null,
  targetTitle: "Fix the narrow card",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  triage: {
    projectId: PROJECT,
    projectTitle: "Business A",
    tracker: "meituan" as const,
    host: "ones.example",
    scope: "repo",
    issueKey: "2048001",
    displayKey: "#2048001",
    issueUrl: "https://ones.example/issues/2048001",
    title: "Fix the narrow card",
    problemSummary: "The card overflows on narrow screens.",
    suspectedFiles: ["BotInboxCard.tsx"],
    missingInfo: "None.",
    clarificationPrompt: "",
  },
};

const matchedTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    matchedThread: {
      threadId: THREAD,
      projectId: PROJECT,
      projectTitle: "Business A",
      title: "Asset inventory work",
      branch: "lg/asset-inventory-mvp",
      reason: "Touches the same inventory schema.",
    },
  },
};

const multiProjectTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    candidateProjects: [
      { projectId: PROJECT, projectTitle: "Business A" },
      { projectId: OTHER_PROJECT, projectTitle: "Business B" },
    ],
  },
};

const deliveryItem = {
  id: "delivery:1",
  kind: "delivery_attention" as const,
  targetThreadId: THREAD,
  targetTitle: "Ship the delivery",
  laneThreadId: null,
  summary: "Server English summary",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  delivery: {
    workItemId: WorkItemId.make("wi:delivery"),
    projectId: PROJECT,
    workItemVersion: 1,
    scopeRevision: 1,
    provider: "meituan" as const,
    issueId: "42",
    issueUrl: "https://ones.example/issues/42",
    repository: "acme/app",
    reason: "needs_confirmation" as const,
    progress: "awaiting_merge" as const,
    requiredPullRequests: 2,
    mergedPullRequests: 1,
    changedServices: 0,
    releasedServices: 0,
    canConfirmScope: true,
    canRefreshDelivery: true,
    pullRequests: [{ url: "https://github.com/acme/app/pull/118", merged: true }],
    services: [],
  },
};

const issueCreateItem = {
  id: "issue-create:1",
  kind: "issue_create_confirm" as const,
  targetThreadId: null,
  targetTitle: "Create the issue",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  issueCreate: {
    projectId: PROJECT,
    projectTitle: "Business A",
    tracker: "meituan",
    scope: "repo-scope",
    title: "Create this issue",
    body: "A detailed body preview that should stay truncated to two lines on the card.",
  },
};

const approvalItem = {
  id: "approval:1",
  kind: "approval" as const,
  targetThreadId: THREAD,
  targetTitle: "Run the test command",
  laneThreadId: null,
  summary: "Waiting for human approval on the test command.",
  detail: "npm test",
  requestId: null,
  requestThreadId: THREAD,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  approval: {
    ...approvalKey,
    requestKind: "command" as const,
    prompt: "npm test --watch=false",
    responseCapability: "live" as const,
  },
};

const userInputItem = {
  id: "input:1",
  kind: "user_input" as const,
  targetThreadId: THREAD,
  targetTitle: "Choose a database",
  laneThreadId: null,
  summary: "Asked a question on the thread",
  detail: null,
  requestId: null,
  requestThreadId: THREAD,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  userInput: {
    requestId: "request-input" as never,
    responseCapability: "live" as const,
    questions: [
      {
        id: "database",
        header: "Database",
        question: "Which database should we use?",
        options: [
          { label: "Postgres", description: "Relational database" },
          { label: "SQLite", description: "Embedded database" },
        ],
        multiSelect: false,
      },
    ],
  },
};

const watchdogConfirmationItem = {
  id: "watchdog:1",
  kind: "watchdog_confirmation" as const,
  targetThreadId: THREAD,
  targetTitle: "Stuck work",
  laneThreadId: LANE,
  summary: "Thread stopped responding.",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
};

const overview = {
  botThreadId: ThreadId.make("thread:bot"),
  routerContextTokens: 1200,
  routerContextWindowTokens: 200000,
  totalBypassedEventCount: 7,
  totalEscalatedEventCount: 0,
  inboxItems: [triageItem],
  lanes: [],
  updatedAt: "2026-01-01T00:00:00Z",
};

const threadShell = (overrides: Record<string, unknown> = {}) => {
  const id = (overrides.id as ThreadId | undefined) ?? THREAD;
  return {
    environmentId: ENV,
    id,
    title: "Stuck work",
    projectId: PROJECT,
    branch: "lg/stuck",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    handoff: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: { status: "running", pendingBackgroundTasks: [] },
    pullRequests: [],
    updatedAt: "2026-01-01T00:00:00Z",
    runtime: {
      status: "running",
      activeRunId: "run:1",
      providerInstanceId: "provider:1",
      providerName: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00Z",
    },
    latestRun: null,
    ...overrides,
  };
};

const fleetSettings = {
  botEnabled: true,
  botThreadId: "thread:bot",
  botGlobalSupervision: true,
  botExcludedThreadIds: [],
  botWatchedThreadIds: [],
  meituanIntegrationEnabled: true,
  meituanRequirementsEnabled: true,
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.alert.mockClear();
  mocks.confirm.mockReset();
  mocks.refresh.mockClear();
  mocks.insets = { top: 0, right: 0, bottom: 0, left: 0 };
  mocks.overview = overview;
  mocks.overviewPending = false;
  mocks.overviewError = null;
  mocks.laneRead = null;
  mocks.watchdog = null;
  mocks.watchdogPending = false;
  mocks.watchdogError = null;
  mocks.projects = [];
  mocks.workItems = [];
  mocks.workItemsPending = false;
  mocks.workItemsError = null;
  mocks.workItemsData = undefined;
  mocks.workItemsSubscribed = false;
  mocks.threadShells = [];
  mocks.serverConfigs = new Map([[ENV, { settings: fleetSettings, workItems: true }]]);
  mocks.onOpenThread.mockClear();
  mocks.appendDraft.mockClear();
  mocks.updateSupervision.mockReset();
  mocks.updateSupervision.mockResolvedValue({ _tag: "Success", value: {} });
  mocks.canRespond = true;
  mocks.canRespondByEnv = new Map();
  mocks.botTargets = [];
  mocks.allConnectedOverviews = new Map();
  mocks.allConnectedWatchdogs = new Map();
  mocks.allConnectedWorkItems = new Map();
  mocks.commands = {};
  mocks.mailbox = {};
});
afterEach(() => {
  act(() => root.unmount());
});

function StatefulMissionInspector() {
  const [activeTab, setActiveTab] = useState<BotMissionTab>("queue");
  return (
    <BotMissionInspector
      embedded
      environmentId={ENV}
      botName="Bot"
      activeTab={activeTab}
      onTabChange={setActiveTab}
      onOpenThread={mocks.onOpenThread}
    />
  );
}

const renderPanel = () => act(() => root.render(<StatefulMissionInspector />));

const renderInspector = () =>
  act(() =>
    root.render(
      <BotMissionInspector
        environmentId={ENV}
        botName="Bot"
        activeTab="queue"
        onTabChange={() => {}}
        onOpenThread={mocks.onOpenThread}
        embedded
      />,
    ),
  );

const buttonByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label,
  );
const buttonByAriaLabel = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const buttonContaining = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.includes(text),
  );
const menuButton = (id: string) =>
  container.querySelector<HTMLButtonElement>(`button[data-menu-action="${id}"]`);

describe("BotMissionInspector queue tab", () => {
  it("shows the two tabs, slim single-line cards, and one primary action", () => {
    renderInspector();

    expect(buttonByLabel("Needs your call")).toBeDefined();
    expect(buttonByLabel("Active & deliveries")).toBeDefined();
    expect(buttonByLabel("Needs your call")?.className).toContain("min-h-9");
    expect(buttonByLabel("Needs your call")?.className).toContain("bg-card");
    expect(
      [...container.querySelectorAll("div")].some((node) =>
        node.className.includes("rounded-xl border border-border/60 bg-subtle p-1"),
      ),
    ).toBe(true);
    expect(container.textContent).toContain("New issue");
    const title = [...container.querySelectorAll("span")].find(
      (node) => node.textContent === "Fix the narrow card",
    );
    expect(title?.dataset.lines).toBe("1");
    const card = [...container.querySelectorAll("div")].find((node) =>
      node.className.includes("border-b border-border/60 py-3.5"),
    );
    expect(card).toBeDefined();
    expect(card?.className).not.toContain("rounded-2xl");
    expect(container.textContent).toContain("#2048001");
    expect(container.textContent).toContain("The card overflows on narrow screens.");
    expect(container.querySelectorAll('[data-tone="primary"]')).toHaveLength(1);
    expect(buttonByLabel("Start thread")).toBeDefined();
    expect(buttonByLabel("Save to To do")).toBeDefined();
  });

  it("allows and declines a live approval inline, including session approval from More", async () => {
    const respondApproval = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.respondApproval = respondApproval;
    mocks.overview = { ...overview, inboxItems: [approvalItem] };
    renderInspector();

    expect(container.textContent).toContain("npm test --watch=false");
    expect(buttonByLabel("Allow")).toBeDefined();
    expect(buttonByLabel("Decline")).toBeDefined();
    expect(buttonByLabel("Allow for session")).toBeDefined();
    expect(menuButton("dismiss")).toBeNull();

    await act(async () => buttonByLabel("Allow")!.click());
    expect(respondApproval).toHaveBeenCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD,
        requestId: "request-approval",
        decision: "accept",
      },
    });

    await act(async () => buttonByLabel("Decline")!.click());
    expect(respondApproval).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD,
        requestId: "request-approval",
        decision: "decline",
      },
    });

    await act(async () => buttonByLabel("Allow for session")!.click());
    expect(respondApproval).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD,
        requestId: "request-approval",
        decision: "acceptForSession",
      },
    });
  });

  it("blocks direct Allow and Allow for session when an approval command preview is truncated", async () => {
    const respondApproval = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.respondApproval = respondApproval;
    const truncatedApproval = {
      ...approvalItem,
      approval: {
        ...approvalItem.approval!,
        prompt: `${"a".repeat(1599)}…`,
        promptTruncated: true,
      },
    };
    mocks.overview = { ...overview, inboxItems: [truncatedApproval] };
    renderInspector();

    expect(buttonByLabel("Allow")).toBeUndefined();
    expect(buttonByLabel("Allow for session")).toBeUndefined();
    expect(buttonByLabel("Open thread")).toBeDefined();
    expect(buttonByLabel("Decline")).toBeDefined();
    expect(container.textContent).toContain(
      "Command preview is truncated. Inspect the full command in the thread.",
    );

    await act(async () => buttonByLabel("Decline")!.click());
    expect(respondApproval).toHaveBeenCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD,
        requestId: "request-approval",
        decision: "decline",
      },
    });
  });

  it("answers a single-choice resumable question with inline options", async () => {
    const respondUserInput = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.respondUserInput = respondUserInput;
    mocks.overview = { ...overview, inboxItems: [userInputItem] };
    renderInspector();

    expect(container.textContent).toContain("Which database should we use?");
    await act(async () => buttonByLabel("SQLite")!.click());
    expect(respondUserInput).toHaveBeenCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD,
        requestId: "request-input",
        answers: { database: "SQLite" },
      },
    });
    expect(buttonByLabel("Open thread")).toBeDefined();
  });

  it("asks for confirmation before forcing recover_now for a watchdog confirmation", async () => {
    const runAction = vi.fn(async () => ({ _tag: "Success", value: { ok: true } }));
    mocks.commands.watchdogAction = runAction;
    mocks.overview = { ...overview, inboxItems: [watchdogConfirmationItem] };
    renderInspector();

    expect(buttonByLabel("Recover now")).toBeDefined();
    await act(async () => buttonByLabel("Recover now")!.click());
    expect(runAction).not.toHaveBeenCalled();
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    const request = mocks.confirm.mock.calls[0]![0] as {
      readonly onConfirm: () => void;
      readonly confirmText: string;
    };
    expect(request.confirmText).toBe("Recover now");
    await act(async () => request.onConfirm());
    expect(runAction).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD, action: "recover_now", force: true },
    });
  });

  it("mutes a watchdog target for one hour without forcing recovery", async () => {
    const runAction = vi.fn(async () => ({ _tag: "Success", value: { ok: true } }));
    mocks.commands.watchdogAction = runAction;
    mocks.overview = { ...overview, inboxItems: [watchdogConfirmationItem] };
    renderInspector();

    await act(async () => buttonByLabel("Mute 1h")!.click());
    expect(runAction).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD, action: "mute", durationMinutes: 60 },
    });
  });

  it("expands triage details and picks a candidate project from More", async () => {
    const actOnTriage = vi.fn(async () => ({
      _tag: "Success",
      value: {
        ok: true,
        action: "start_lane",
        threadId: null,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: null,
        message: null,
      },
    }));
    mocks.commands.actOnTriage = actOnTriage;
    mocks.overview = { ...overview, inboxItems: [multiProjectTriageItem] };
    renderInspector();

    expect(container.textContent).not.toContain("BotInboxCard.tsx");
    await act(async () => menuButton("details")!.click());
    expect(container.textContent).toContain("BotInboxCard.tsx");
    expect(container.textContent).toContain("Missing");

    await act(async () => menuButton("project:proj:2")!.click());
    await act(async () => buttonByLabel("Start thread")!.click());
    expect(actOnTriage).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "start_lane", projectId: OTHER_PROJECT },
    });

    await act(async () => menuButton("clarify")!.click());
    expect(actOnTriage).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "clarify" },
    });
    await act(async () => menuButton("ignore")!.click());
    expect(actOnTriage).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "ignore" },
    });
  });

  it("continues a matched thread and shows its details only when expanded", async () => {
    const actOnTriage = vi.fn(async () => ({
      _tag: "Success",
      value: {
        ok: true,
        action: "continue_thread",
        threadId: THREAD,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: null,
        message: null,
      },
    }));
    mocks.commands.actOnTriage = actOnTriage;
    mocks.overview = { ...overview, inboxItems: [matchedTriageItem] };
    renderInspector();

    await act(async () => menuButton("details")!.click());
    expect(container.textContent).toContain("Active thread");
    expect(container.textContent).toContain("Asset inventory work");
    await act(async () => buttonByLabel("Continue thread")!.click());
    expect(actOnTriage).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "continue_thread", threadId: THREAD },
    });
    expect(mocks.onOpenThread).toHaveBeenCalledWith(THREAD);
  });

  it("shows loading and error states with a working Retry, never a fake empty inbox", () => {
    mocks.overview = null;
    mocks.overviewPending = true;
    renderInspector();
    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("Nothing needs your call yet");

    mocks.overviewPending = false;
    mocks.overviewError = "Overview failed";
    mocks.refresh.mockClear();
    renderInspector();
    expect(container.textContent).toContain("Overview failed");
    expect(container.textContent).not.toContain("Nothing needs your call yet");
    act(() => buttonByLabel("Retry")!.click());
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("distinguishes the first-time empty state from all caught up", () => {
    mocks.overview = {
      ...overview,
      inboxItems: [],
      totalBypassedEventCount: 0,
      totalEscalatedEventCount: 0,
    };
    renderInspector();
    expect(container.textContent).toContain("Nothing needs your call yet");

    mocks.overview = { ...overview, inboxItems: [], totalBypassedEventCount: 4 };
    renderInspector();
    expect(container.textContent).toContain("All caught up");
  });

  it("groups updates into a recent digest and clears them in one batch", async () => {
    const dismissMany = vi.fn(async () => ({
      _tag: "Success",
      value: { ok: true, dismissedCount: 3, dismissedIds: ["ms:1", "m:2", "m:1"] },
    }));
    mocks.commands.dismissMany = dismissMany;
    mocks.overview = {
      ...overview,
      inboxItems: [
        {
          id: "ms:1",
          kind: "milestone_ready",
          targetThreadId: THREAD,
          targetTitle: "Sync upstream",
          laneThreadId: null,
          summary: "Run completed",
          detail: null,
          requestId: null,
          createdAt: "2026-01-01T01:00:00Z",
          resolvedAt: null,
        },
        {
          id: "m:1",
          kind: "mention",
          targetThreadId: THREAD,
          targetTitle: "Sync upstream",
          laneThreadId: null,
          summary: "Mentioned",
          detail: null,
          requestId: null,
          createdAt: "2026-01-01T02:00:00Z",
          resolvedAt: null,
        },
        {
          id: "m:2",
          kind: "mention",
          targetThreadId: THREAD,
          targetTitle: "Sync upstream",
          laneThreadId: null,
          summary: "Mentioned",
          detail: null,
          requestId: null,
          createdAt: "2026-01-01T03:00:00Z",
          resolvedAt: null,
        },
      ],
    };
    renderInspector();

    expect(container.textContent).toContain("Recent updates");
    expect(container.textContent).toContain("×3");
    await act(async () => buttonByLabel("Clear all")!.click());
    expect(dismissMany).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemIds: ["ms:1", "m:2", "m:1"] },
    });
  });

  it("hides recent updates while decisions still need a call", () => {
    mocks.overview = {
      ...overview,
      inboxItems: [
        approvalItem,
        {
          id: "m:1",
          kind: "mention",
          targetThreadId: THREAD,
          targetTitle: "Sync upstream",
          laneThreadId: null,
          summary: "Mentioned",
          detail: null,
          requestId: null,
          createdAt: "2026-01-01T02:00:00Z",
          resolvedAt: null,
        },
      ],
    };
    renderInspector();
    expect(container.textContent).toContain("Run the test command");
    expect(container.textContent).not.toContain("Recent updates");
  });

  it("renders zero-service Meituan delivery summaries with PR and service metadata", () => {
    mocks.overview = { ...overview, inboxItems: [deliveryItem] };
    renderInspector();

    expect(container.textContent).toContain("Delivery check");
    expect(container.textContent).toContain(
      "Confirm PR-only delivery for #42 (1/2 PRs merged, no MCM services).",
    );
    expect(container.textContent).toContain("app #118 · Merged");
    expect(container.textContent).toContain("No MCM services (PR-only)");
    expect(container.textContent).not.toContain("Server English summary");
  });

  it("renders delivery overflow badges when preview lists are truncated", () => {
    const pullRequests = Array.from({ length: 6 }, (_, index) => ({
      url: `https://github.com/acme/app/pull/${index + 1}`,
      merged: false,
    }));
    const services = [
      { appkey: "acme.api", target: "prod", released: false },
      { appkey: "acme.api", target: "staging", released: true },
      ...Array.from({ length: 4 }, (_, index) => ({
        appkey: `acme.app${index}`,
        target: "prod",
        released: false,
      })),
    ];
    mocks.overview = {
      ...overview,
      inboxItems: [
        {
          ...deliveryItem,
          delivery: {
            ...deliveryItem.delivery,
            reason: "awaiting_plan",
            progress: "awaiting_plan",
            requiredPullRequests: 8,
            mergedPullRequests: 0,
            changedServices: 8,
            releasedServices: 1,
            canConfirmScope: false,
            canCreateMcm: true,
            canSkipRelease: true,
            pullRequests,
            services,
          },
        },
      ],
    };
    renderInspector();

    expect(container.textContent).toContain("acme.api · prod");
    expect(container.textContent).toContain("acme.api · staging");
    expect(container.textContent?.match(/\+2/g)).toHaveLength(2);
  });

  it("renders a compact issue preview with tracker, project, scope and truncated body", () => {
    mocks.overview = { ...overview, inboxItems: [issueCreateItem] };
    renderInspector();

    expect(container.textContent).toContain("Create issue");
    expect(container.textContent).toContain("ONES");
    expect(container.textContent).toContain("Business A");
    expect(container.textContent).toContain("repo-scope");
    const body = [...container.querySelectorAll("span")].find((node) =>
      node.textContent?.startsWith("A detailed body preview"),
    );
    expect(body).toBeDefined();
    expect(body?.dataset.lines).toBe("2");
  });

  it("explains when an approval can no longer be answered inline", () => {
    mocks.overview = {
      ...overview,
      inboxItems: [
        {
          ...approvalItem,
          approval: { ...approvalItem.approval, responseCapability: "not_resumable" as const },
        },
      ],
    };
    renderInspector();

    expect(container.textContent).toContain(
      "This request can no longer be approved here. Open the thread to continue.",
    );
    expect(buttonByLabel("Open thread")).toBeDefined();
    expect(buttonByLabel("Allow")).toBeUndefined();
  });

  it("hints to reply in the original thread when no quick options are available", () => {
    mocks.overview = {
      ...overview,
      inboxItems: [
        {
          ...userInputItem,
          userInput: {
            ...userInputItem.userInput,
            questions: [
              {
                ...userInputItem.userInput.questions[0]!,
                options: [],
              },
            ],
          },
        },
      ],
    };
    renderInspector();

    expect(container.textContent).toContain("Reply in the original thread to answer.");
    expect(buttonByLabel("Open thread")).toBeDefined();
  });

  it("keeps an explicit Open supervision action and Dismiss for lane attention", () => {
    const laneAttentionItem = {
      id: "lane:1",
      kind: "lane_attention" as const,
      targetThreadId: THREAD,
      targetTitle: "Lane needs attention",
      laneThreadId: LANE,
      summary: "Lane stalled",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T00:00:00Z",
      resolvedAt: null,
    };
    mocks.overview = {
      ...overview,
      inboxItems: [laneAttentionItem],
      lanes: [
        {
          targetThreadId: THREAD,
          laneThreadId: LANE,
          targetTitle: "Lane needs attention",
          laneStatus: null,
          laneExists: true,
          bypassedEventCount: 0,
          escalatedEventCount: 0,
          lastEventAt: null,
          lastEventSummary: null,
          lanePath: null,
          targetStatus: "running",
        },
      ],
    };
    renderInspector();

    expect(buttonByLabel("Open thread to handle")).toBeDefined();
    expect(buttonByLabel("Dismiss")).toBeDefined();
    expect(menuButton("open_lane")?.textContent?.trim()).toBe("Supervision log");
    act(() => buttonByLabel("Open thread to handle")!.click());
    expect(mocks.onOpenThread).toHaveBeenCalledWith(THREAD);

    mocks.onOpenThread.mockClear();
    act(() => menuButton("open_lane")!.click());
    expect(mocks.onOpenThread).toHaveBeenCalledWith(LANE);

    mocks.onOpenThread.mockClear();
    mocks.overview = { ...overview, inboxItems: [laneAttentionItem], lanes: [] };
    renderInspector();
    expect(menuButton("open_lane")).toBeNull();
    act(() => buttonByLabel("Open thread to handle")!.click());
    expect(mocks.onOpenThread).toHaveBeenCalledWith(THREAD);
  });
});

describe("BotMissionInspector fleet tab", () => {
  const openFleet = () => {
    renderPanel();
    act(() => buttonByLabel("Active & deliveries")!.click());
  };

  it("renders summary, health monitor, and probe strip", async () => {
    mocks.watchdog = {
      enabled: true,
      botTarget: null,
      targets: [],
      logs: [],
      updatedAt: "2026-01-01T00:00:00Z",
      tier1IntervalSeconds: 45,
    };
    mocks.threadShells = [threadShell()];
    openFleet();

    expect(container.textContent).toContain("1 running · 0 waiting");
    expect(container.textContent).toContain("Healthy");
    const health =
      buttonByAriaLabel("Healthy · 1788220800s") ??
      [...container.querySelectorAll("button")].find(
        (button) =>
          button.className.includes("min-h-11") && button.textContent?.includes("Healthy"),
      );
    expect(health).toBeDefined();
    act(() => health!.click());
    expect(container.textContent).toContain("Bot self-check");
    expect(buttonByLabel("Refresh")).toBeDefined();
    mocks.refresh.mockClear();
    act(() => buttonByLabel("Refresh")!.click());
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("expands a fleet row to its diagnosis and watchdog actions", async () => {
    const runAction = vi.fn(async () => ({ _tag: "Success", value: { ok: true } }));
    mocks.commands.watchdogAction = runAction;
    mocks.watchdog = {
      enabled: true,
      botTarget: null,
      targets: [
        {
          threadId: THREAD,
          title: "Stuck work",
          targetKind: "supervised_thread",
          healthStatus: "circuit_open",
          circuitState: "open",
          faultKind: "silent_stall",
          recoveryCount: 3,
          maxRecoveryAttempts: 3,
          lastErrorFingerprint: null,
          lastErrorSummary: "Loop detected",
          nextRetryAt: null,
          mutedUntil: null,
          lastCheckedAt: "2026-01-01T00:00:00Z",
          lastRecoveredAt: null,
          lanePath: null,
          confirmationReason: null,
          tier2Status: "disabled",
          tier2CheckedAt: null,
          tier2Summary: null,
        },
      ],
      logs: [],
      updatedAt: "2026-01-01T00:00:00Z",
      tier1IntervalSeconds: 45,
    };
    mocks.threadShells = [threadShell()];
    openFleet();

    expect(container.textContent).toContain("Stuck work");
    expect(container.textContent).toContain("Auto-retry paused");
    expect(container.textContent).toContain("1 attention");
    expect(container.textContent).not.toContain("Fault diagnosis");
    act(() => buttonByLabel("Diagnosis")!.click());
    expect(container.textContent).toContain("Fault diagnosis");
    expect(container.textContent).toContain("Loop detected");
    await act(async () => buttonByLabel("Resume & retry")!.click());
    expect(runAction).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD, action: "reset_circuit" },
    });
    await act(async () => buttonByLabel("Mute 1h")!.click());
    expect(runAction).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD, action: "mute", durationMinutes: 60 },
    });
  });

  it("opens a thread from the fleet row and pauses supervision from the drawer", async () => {
    mocks.threadShells = [threadShell()];
    mocks.overview = {
      ...overview,
      lanes: [
        {
          targetThreadId: THREAD,
          laneThreadId: LANE,
          targetTitle: "Stuck work",
          laneStatus: null,
          laneExists: true,
          bypassedEventCount: 0,
          escalatedEventCount: 0,
          lastEventAt: null,
          lastEventSummary: null,
          lanePath: null,
          targetStatus: "running",
        },
      ],
    };
    mocks.laneRead = {
      threadId: THREAD,
      path: ".t3/bot/lanes/thread.md",
      exists: true,
      content:
        "# Bot Lane: Stuck work\n- Branch: lg/stuck\n\n## Goal\n\nDrive delivery to completion\n",
      updatedAt: null,
    };
    openFleet();

    act(() => buttonByAriaLabel("Stuck work")!.click());
    expect(mocks.onOpenThread).toHaveBeenCalledWith(THREAD);

    act(() => buttonByLabel("Supervision")!.click());
    expect(container.textContent).toContain("No supervision events yet.");
    expect(container.textContent).toContain("Supervision goal");
    expect(container.textContent).toContain("Drive delivery to completion");
    await act(async () => buttonByLabel("Pause supervision")!.click());
    expect(mocks.updateSupervision).toHaveBeenCalledWith(ENV, THREAD, "pause");
    const dock = [...container.querySelectorAll("div")].find((node) =>
      node.className.includes("border-t border-border/60 bg-screen"),
    );
    expect(dock).toBeDefined();
    expect(dock?.querySelector('input[aria-label="New todo"]')).not.toBeNull();
  });

  it("offers Unmute inside the drawer for a muted row whose circuit is closed", async () => {
    const runAction = vi.fn(async () => ({ _tag: "Success", value: { ok: true } }));
    mocks.commands.watchdogAction = runAction;
    mocks.watchdog = {
      enabled: true,
      botTarget: null,
      targets: [
        {
          threadId: THREAD,
          title: "Quiet work",
          targetKind: "supervised_thread",
          healthStatus: "muted",
          circuitState: "closed",
          faultKind: null,
          recoveryCount: 0,
          maxRecoveryAttempts: 3,
          lastErrorFingerprint: null,
          lastErrorSummary: null,
          nextRetryAt: null,
          mutedUntil: "2099-01-01T00:00:00Z",
          lastCheckedAt: "2026-01-01T00:00:00Z",
          lastRecoveredAt: null,
          lanePath: null,
          confirmationReason: null,
          tier2Status: "disabled",
          tier2CheckedAt: null,
          tier2Summary: null,
        },
      ],
      logs: [],
      updatedAt: "2026-01-01T00:00:00Z",
      tier1IntervalSeconds: 45,
    };
    mocks.threadShells = [threadShell({ title: "Quiet work" })];
    openFleet();

    act(() => buttonByLabel("Supervision")!.click());
    await act(async () => buttonByLabel("Unmute")!.click());
    expect(runAction).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD, action: "unmute" },
    });
  });

  it("collapses paused supervision and resumes with one click", async () => {
    mocks.serverConfigs = new Map([
      [
        ENV,
        {
          settings: {
            ...fleetSettings,
            botGlobalSupervision: false,
            botWatchedThreadIds: [],
            botExcludedThreadIds: [THREAD],
          },
        },
      ],
    ]);
    mocks.threadShells = [threadShell()];
    openFleet();

    expect(container.textContent).toContain("Paused supervision");
    expect(container.textContent).not.toContain("Resume");
    act(() => buttonContaining("Paused supervision")!.click());
    await act(async () => buttonByLabel("Resume")!.click());
    expect(mocks.updateSupervision).toHaveBeenCalledWith(ENV, THREAD, "resume");
  });

  it("lists todos with Start thread and Archive and creates a todo from the dock", async () => {
    const mutateWorkItem = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.mutateWorkItem = mutateWorkItem;
    mocks.projects = [
      {
        environmentId: ENV,
        id: PROJECT,
        title: "Business A",
        workspaceRoot: "/work/a",
        archivedAt: null,
        isScratch: false,
      },
    ];
    mocks.workItems = [
      {
        id: WorkItemId.make("wi:todo"),
        projectId: PROJECT,
        title: "Draft the release notes",
        description: "",
        specRevision: 1,
        version: 1,
        status: "todo",
        priority: "P2",
        archived: false,
        createdAt: "2099-01-01T00:00:00Z",
        updatedAt: "2099-01-01T00:00:00Z",
        executionCount: 0,
        activeExecutionCount: 0,
      },
    ];
    openFleet();

    expect(container.textContent).toContain("Draft the release notes");
    expect(container.textContent).toContain("Business A");
    const todoScroll = container.querySelector<HTMLElement>(
      '.max-h-36[data-nested-scroll-enabled="true"]',
    );
    expect(todoScroll).not.toBeNull();
    expect(todoScroll?.textContent).toContain("Draft the release notes");
    await act(async () => buttonByLabel("Start thread")!.click());
    expect(mocks.appendDraft).toHaveBeenCalledWith(
      expect.any(String),
      [
        "Pick up this work item and drive it to delivery.",
        "Work item: Draft the release notes",
        "Work item id: wi:todo",
        "Project: Business A",
      ].join("\n"),
    );

    await act(async () => buttonByLabel("Archive")!.click());
    expect(mutateWorkItem).toHaveBeenCalledWith({
      environmentId: ENV,
      input: expect.objectContaining({
        type: "archive",
        id: WorkItemId.make("wi:todo"),
        expectedVersion: 1,
        archived: true,
      }),
    });

    const input = container.querySelector<HTMLInputElement>('input[aria-label="New todo"]')!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "Follow up on tests");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttonByLabel("Add")!.click());
    expect(mutateWorkItem).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: expect.objectContaining({
        type: "create",
        projectId: PROJECT,
        title: "Follow up on tests",
      }),
    });
  });

  it("pads the fixed todo dock above the bottom safe area", () => {
    mocks.insets = { top: 0, right: 0, bottom: 24, left: 0 };
    openFleet();

    const dock = [...container.querySelectorAll<HTMLElement>("div")].find((node) =>
      node.className.includes("border-t border-border/60 bg-screen"),
    );
    expect(dock).toBeDefined();
    expect(dock?.style.paddingBottom).toBe("24px");
  });

  it("skips workItemsLive and disables todo creation when work items are unsupported", () => {
    mocks.serverConfigs = new Map([[ENV, { settings: fleetSettings, workItems: false }]]);
    mocks.workItemsError = "Work items are disabled on this server.";
    mocks.projects = [
      {
        environmentId: ENV,
        id: PROJECT,
        title: "Business A",
        workspaceRoot: "/work/a",
        archivedAt: null,
        isScratch: false,
      },
    ];
    openFleet();

    expect(mocks.workItemsSubscribed).toBe(false);
    expect(container.textContent).not.toContain("Work items are disabled on this server.");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="New todo"]')!;
    expect(input.disabled).toBe(true);
    expect(buttonByLabel("Add")!.disabled).toBe(true);
  });
  it("keeps the Missing row out of triage details when nothing is missing", async () => {
    mocks.overview = {
      ...overview,
      inboxItems: [{ ...triageItem, triage: { ...triageItem.triage, missingInfo: "  " } }],
    };
    renderPanel();
    await act(async () => menuButton("details")!.click());
    expect(container.textContent).toContain("Problem");
    expect(container.textContent).not.toContain("Missing");
  });
});

describe("BotMissionInspector multi-machine supervision", () => {
  const ENV_B = EnvironmentId.make("env:2");
  const THREAD_B = ThreadId.make("thread:2");
  const PROJECT_B = ProjectId.make("proj:b");

  it("defaults to All machines, shows owning badges, filters per machine, and routes approvals to each owning environment", async () => {
    const respondApproval = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.respondApproval = respondApproval;
    const approvalB = {
      ...approvalItem,
      id: "approval:b1",
      targetThreadId: THREAD_B,
      requestThreadId: THREAD_B,
      targetTitle: "Deploy on Build Box",
      approval: {
        ...approvalItem.approval,
        requestId: "req-b1" as never,
        prompt: "deploy --prod",
      },
    };
    mocks.botTargets = [
      { environmentId: ENV, label: "Local Mac", settings: fleetSettings },
      { environmentId: ENV_B, label: "Build Box", settings: fleetSettings },
    ];
    mocks.overview = { ...overview, inboxItems: [approvalItem] };
    mocks.allConnectedOverviews = new Map([
      [ENV, mocks.overview],
      [ENV_B, { ...overview, inboxItems: [approvalB] }],
    ]);

    renderPanel();

    expect(buttonByLabel("All machines")).toBeDefined();
    expect(buttonByAriaLabel("Local Mac, 1 pending")).not.toBeNull();
    expect(buttonByAriaLabel("Build Box, 1 pending")).not.toBeNull();
    expect(container.textContent).toContain("Run the test command");
    expect(container.textContent).toContain("Deploy on Build Box");
    expect(container.textContent).toContain("Local Mac");
    expect(container.textContent).toContain("Build Box");

    // Filter to Build Box and approve inline; RPC routes directly to ENV_B.
    act(() => buttonByAriaLabel("Build Box, 1 pending")!.click());
    expect(container.textContent).toContain("Deploy on Build Box");
    expect(container.textContent).not.toContain("Run the test command");
    await act(async () => buttonByLabel("Allow")!.click());
    expect(respondApproval).toHaveBeenCalledWith({
      environmentId: ENV_B,
      input: {
        threadId: THREAD_B,
        requestId: "req-b1",
        decision: "accept",
      },
    });
  });

  it("enforces per-environment runtime request permissions across machines", async () => {
    const respondApproval = vi.fn(async () => ({ _tag: "Success", value: {} }));
    mocks.commands.respondApproval = respondApproval;
    mocks.canRespondByEnv = new Map([
      [ENV, true],
      [ENV_B, false],
    ]);
    const approvalB = {
      ...approvalItem,
      id: "approval:b2",
      targetThreadId: THREAD_B,
      requestThreadId: THREAD_B,
      targetTitle: "Read-only machine command",
      approval: {
        ...approvalItem.approval,
        requestId: "req-b2" as never,
      },
    };
    mocks.botTargets = [
      { environmentId: ENV, label: "Local Mac", settings: fleetSettings },
      { environmentId: ENV_B, label: "Readonly Box", settings: fleetSettings },
    ];
    mocks.overview = { ...overview, inboxItems: [approvalItem] };
    mocks.allConnectedOverviews = new Map([
      [ENV, mocks.overview],
      [ENV_B, { ...overview, inboxItems: [approvalB] }],
    ]);

    renderPanel();
    const allowButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
      (button) => button.textContent?.trim() === "Allow",
    );
    expect(allowButtons).toHaveLength(1);
    await act(async () => allowButtons[0]!.click());
    expect(respondApproval).toHaveBeenCalledTimes(1);
    expect(respondApproval).toHaveBeenCalledWith(expect.objectContaining({ environmentId: ENV }));
  });

  it("aggregates Fleet supervised threads across machines and opens sibling threads with their environmentId", () => {
    mocks.botTargets = [
      { environmentId: ENV, label: "Local Mac", settings: fleetSettings },
      { environmentId: ENV_B, label: "Build Box", settings: fleetSettings },
    ];
    mocks.serverConfigs = new Map([
      [ENV, { settings: fleetSettings, workItems: true }],
      [ENV_B, { settings: fleetSettings, workItems: false }],
    ]);
    mocks.threadShells = [
      threadShell({ environmentId: ENV, id: THREAD, title: "Local refactor" }),
      threadShell({
        environmentId: ENV_B,
        id: THREAD_B,
        projectId: PROJECT_B,
        title: "Remote release",
      }),
    ];

    renderPanel();
    act(() => buttonByLabel("Active & deliveries")!.click());

    expect(container.textContent).toContain("Local refactor");
    expect(container.textContent).toContain("Remote release");
    expect(container.textContent).toContain("Build Box");

    act(() => buttonByAriaLabel("Remote release")!.click());
    expect(mocks.onOpenThread).toHaveBeenCalledWith(THREAD_B, ENV_B);
  });

  it("surfaces sibling watchdog circuit-open faults in All machines Fleet view and never reports Healthy", () => {
    mocks.botTargets = [
      { environmentId: ENV, label: "Local Mac", settings: fleetSettings },
      { environmentId: ENV_B, label: "Build Box", settings: fleetSettings },
    ];
    mocks.serverConfigs = new Map([
      [ENV, { settings: fleetSettings, workItems: true }],
      [ENV_B, { settings: fleetSettings, workItems: true }],
    ]);
    mocks.watchdog = {
      enabled: true,
      botTarget: null,
      targets: [],
      logs: [],
      updatedAt: "2026-01-01T00:00:00Z",
      tier1IntervalSeconds: 45,
    };
    mocks.allConnectedWatchdogs = new Map([
      [
        ENV_B,
        {
          enabled: true,
          botTarget: null,
          targets: [
            {
              threadId: THREAD_B,
              title: "Stuck remote release",
              targetKind: "supervised_thread",
              healthStatus: "circuit_open",
              circuitState: "open",
              faultKind: "silent_stall",
              recoveryCount: 3,
              maxRecoveryAttempts: 3,
              lastErrorFingerprint: null,
              lastErrorSummary: "Remote loop detected",
              nextRetryAt: null,
              mutedUntil: null,
              lastCheckedAt: "2026-01-01T00:00:00Z",
              lastRecoveredAt: null,
              lanePath: null,
              confirmationReason: null,
              tier2Status: "disabled",
              tier2CheckedAt: null,
              tier2Summary: null,
            },
          ],
          logs: [],
          updatedAt: "2026-01-01T00:00:00Z",
          tier1IntervalSeconds: 45,
        },
      ],
    ]);
    mocks.threadShells = [
      threadShell({ environmentId: ENV, id: THREAD, title: "Local refactor" }),
      threadShell({
        environmentId: ENV_B,
        id: THREAD_B,
        projectId: PROJECT_B,
        title: "Stuck remote release",
      }),
    ];

    renderPanel();
    act(() => buttonByLabel("Active & deliveries")!.click());

    expect(container.textContent).toContain("1 attention");
    expect(container.textContent).not.toContain("Healthy");
    expect(container.textContent).toContain("Auto-retry paused");
    act(() => buttonByLabel("Diagnosis")!.click());
    expect(container.textContent).toContain("Remote loop detected");
  });

  it("ensures Bot thread and navigates when starting a sibling Todo in sheet mode, and dismisses sheet on clarify when already on Bot thread", async () => {
    const closeSheet = vi.fn((then?: () => void) => then?.());
    const BOT_THREAD_A = ThreadId.make("thread:bot");
    const BOT_THREAD_B = ThreadId.make("thread:bot-b");
    const ensureBot = vi.fn(async () => ({
      _tag: "Success",
      value: { threadId: BOT_THREAD_B },
    }));
    const actOnTriage = vi.fn(async () => ({
      _tag: "Success",
      value: {
        ok: true,
        action: "clarify",
        threadId: BOT_THREAD_A,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: "Please clarify acceptance criteria.",
        message: null,
      },
    }));
    mocks.commands.ensureBot = ensureBot;
    mocks.commands.actOnTriage = actOnTriage;
    mocks.botTargets = [
      { environmentId: ENV, label: "Local Mac", settings: fleetSettings },
      {
        environmentId: ENV_B,
        label: "Build Box",
        settings: { ...fleetSettings, botThreadId: null },
      },
    ];
    mocks.serverConfigs = new Map([
      [ENV, { settings: fleetSettings, workItems: true }],
      [ENV_B, { settings: { ...fleetSettings, botThreadId: null }, workItems: true }],
    ]);
    mocks.overview = { ...overview, botThreadId: BOT_THREAD_A, inboxItems: [triageItem] };
    mocks.allConnectedOverviews = new Map([
      [ENV, mocks.overview],
      [ENV_B, { ...overview, botThreadId: null, inboxItems: [] }],
    ]);
    mocks.allConnectedWorkItems = new Map([
      [
        ENV_B,
        [
          {
            id: WorkItemId.make("wi:remote-todo"),
            projectId: PROJECT_B,
            title: "Ship remote task",
            description: "",
            specRevision: 1,
            version: 1,
            status: "todo",
            priority: "P2",
            archived: false,
            createdAt: "2099-01-01T00:00:00Z",
            updatedAt: "2099-01-01T00:00:00Z",
            executionCount: 0,
            activeExecutionCount: 0,
          },
        ],
      ],
    ]);

    function SheetWrappedInspector() {
      const [tab, setTab] = useState<BotMissionTab>("queue");
      return (
        <InspectorSheetContext value={closeSheet}>
          <BotMissionInspector
            embedded
            environmentId={ENV}
            botName="Bot"
            activeTab={tab}
            onTabChange={setTab}
            onOpenThread={mocks.onOpenThread}
            currentThreadId={BOT_THREAD_A}
          />
        </InspectorSheetContext>
      );
    }

    act(() => root.render(<SheetWrappedInspector />));

    // Clarify while already on BOT_THREAD_A drafts prompt and dismisses sheet without pushing a duplicate route.
    await act(async () => menuButton("clarify")!.click());
    expect(mocks.appendDraft).toHaveBeenCalledWith(
      `${ENV}:${BOT_THREAD_A}`,
      "Please clarify acceptance criteria.",
    );
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(mocks.onOpenThread).not.toHaveBeenCalled();

    // Switch to Fleet tab and start sibling Todo whose botThreadId is null -> ensures Bot, drafts, closes sheet, and navigates.
    closeSheet.mockClear();
    mocks.appendDraft.mockClear();
    act(() => buttonByLabel("Active & deliveries")!.click());
    await act(async () => buttonByLabel("Start thread")!.click());

    expect(ensureBot).toHaveBeenCalledWith({ environmentId: ENV_B, input: {} });
    expect(mocks.appendDraft).toHaveBeenCalledWith(
      `${ENV_B}:${BOT_THREAD_B}`,
      expect.stringContaining("Ship remote task"),
    );
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(mocks.onOpenThread).toHaveBeenCalledWith(BOT_THREAD_B, ENV_B);
  });
});

// Keep the wrapper helper referenced for type checks in this fixture.
void Children;
