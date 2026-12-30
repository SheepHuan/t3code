import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { getMessages } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
      get connectedEnvironmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      get projectsAtom() {
        return projectsAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));
const serverMocks = vi.hoisted(() => ({
  workItemsLive: vi.fn(),
  daxiangApproval: vi.fn(),
}));
const configAtomById = Atom.family((_id: string) => Atom.make<unknown>(null));
const workItemsAtomById = Atom.family((_id: string) => Atom.make<unknown>(AsyncResult.initial()));
const approvalAtomById = Atom.family((_id: string) => Atom.make<unknown>(AsyncResult.initial()));
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((id: string) => configAtomById(id)) as never,
      workItemsLive: ((target: { readonly environmentId: string }) => {
        serverMocks.workItemsLive(target);
        return workItemsAtomById(target.environmentId);
      }) as never,
      daxiangApproval: ((target: { readonly environmentId: string }) => {
        serverMocks.daxiangApproval(target);
        return approvalAtomById(target.environmentId);
      }) as never,
    },
  };
});

import { useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const projectsAtom = Atom.make(
  ["project", "other"].map((id) => ({
    id,
    environmentId: "one",
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
    scripts: [],
  })),
);
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  latestRunCompletionSilent: false,
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    latestRunCompletionSilent: input.latestRunCompletionSilent,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  stack.defer(() =>
    useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] }),
  );
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const location = { pathname: "/", search: {} as Record<string, unknown> };
  const router = {
    state: { matches: [route], location },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      location.pathname = `/${environmentId}/${threadId}`;
      location.search = {};
      for (const listener of routeListeners) listener();
    },
    openBotRoute: (search: Record<string, unknown> = {}) => {
      route.params = {};
      location.pathname = "/bot";
      location.search = search;
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents a single completion when a connected monitor finishes its run with a final wake", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  state.mode = "notifications-and-sound";
  app.start();
  const watching = (
    turnId: string,
    turnState: string,
    completedAt: string | null,
    latestRunBackgroundWake: boolean,
    pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
  ) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId, state: turnState, completedAt },
          }),
          latestRunBackgroundWake,
          pendingBackgroundTasks,
        },
      ],
    }),
  });
  const monitor = [{ taskId: "watch", kind: "monitor" as const }];
  const titles = () => TestNotification.sent.map(({ title }) => title);
  state.shells.set(
    "one",
    watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  state.shells.set("one", watching("wake", "running", null, true, monitor));
  state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor));
  expect(titles()).toEqual(["Thread completed"]);

  // The adapter drains the roster before the final wake starts.
  state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
  expect(titles()).toEqual(["Thread completed"]);

  state.shells.set("one", watching("final", "running", null, false, []));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(titles()).toEqual(["Thread completed", "Thread completed"]);
  expect(state.sound).toHaveBeenCalledTimes(2);
});

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it.each([
  { label: "desktop notifications", mode: "notifications", inApp: false, focused: false },
  { label: "in-app toasts", mode: "notifications-and-sound", inApp: true, focused: true },
] as const)(
  "ignores bot supervision lane completions but still announces normal threads ($label)",
  async ({ mode, inApp, focused: appFocused }) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = mode;
    state.inApp = inApp;
    focused = appFocused;
    app.start();

    state.shells.set(
      "one",
      shell({
        id: "bot:lane:thread-1",
        latestTurn: { turnId: "lane-run", state: "running", completedAt: null },
      }),
    );
    state.shells.set(
      "one",
      shell({
        id: "bot:lane:thread-1",
        latestTurn: {
          turnId: "lane-run",
          state: "completed",
          completedAt: "2026-09-13T07:00:01.000Z",
        },
      }),
    );
    await getMessages();
    await Promise.resolve();
    expect(TestNotification.sent).toEqual([]);
    expect(state.toast).not.toHaveBeenCalled();
    expect(state.sound).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);

    state.shells.set(
      "one",
      shell({
        id: "thread-1",
        latestTurn: { turnId: "run-1", state: "running", completedAt: null },
      }),
    );
    state.shells.set(
      "one",
      shell({
        id: "thread-1",
        latestTurn: {
          turnId: "run-1",
          state: "completed",
          completedAt: "2026-09-13T07:00:02.000Z",
        },
      }),
    );
    if (inApp) {
      await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1));
      expect(TestNotification.sent).toEqual([]);
    } else {
      await vi.waitFor(() =>
        expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]),
      );
      expect(state.badge).toHaveBeenLastCalledWith(1);
    }
    expect(state.sound).toHaveBeenCalledTimes(inApp ? 1 : 0);
  },
);

it("closes a completion notification once the thread is read on another client", async () => {
  await using app = setup();
  app.start();
  const completedAt = "2026-09-13T07:05:00.000Z";
  const completed = (lastVisitedAt: string | null) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId: "turn", state: "completed", completedAt },
          }),
          lastVisitedAt: lastVisitedAt === null ? null : DateTime.makeUnsafe(lastVisitedAt),
        },
      ],
    }),
  });
  state.shells.set("one", completed(null));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Thread completed");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.shells.set("one", completed("2026-09-13T07:06:00.000Z"));
  expect(notification.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("gives each Windows notification for a thread its own tag and closes the previous one", async () => {
  await using app = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  app.start();
  const waiting = (pendingRequestId: string) =>
    shell({ hasPendingApprovals: true, pendingRequestId });
  state.shells.set("one", waiting("request-1"));
  state.shells.set("one", waiting("request-2"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  const [first, second] = TestNotification.sent;
  expect(second!.tag).not.toBe(first!.tag);
  expect(first!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  second!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("follows this tab's project filter without replaying suppressed alerts", async () => {
  await using app = setup();
  app.start();
  const completed = (turnId: string, completedAt: string) =>
    shell({ latestTurn: { turnId, state: "completed", completedAt } });
  const titles = () => TestNotification.sent.map(({ title }) => title);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  state.shells.set("one", completed("turn", "2026-09-13T07:00:01.000Z"));
  expect(titles()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  expect(titles()).toEqual([]);

  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completed("next", "2026-09-13T07:00:05.000Z"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("keeps delivery alerts silent on the first snapshot and does not resubscribe on config refresh", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.inApp = true;
  focused = true;
  const deliveryConfig = {
    workItemDelivery: true,
    environment: { capabilities: {} },
    settings: {},
  };
  registry.set(configAtomById("one"), deliveryConfig);
  app.start();
  await vi.waitFor(() => expect(serverMocks.workItemsLive).toHaveBeenCalledTimes(1));
  const item = (id: string) => ({
    id,
    projectId: "project",
    title: `Task ${id}`,
    archived: false,
    issue: { provider: "github", id: "1", repository: "acme/app" },
    deliverySummary: { revision: 1, progress: "delivery_exception", error: "boom" },
  });
  registry.set(workItemsAtomById("one"), AsyncResult.success({ items: [item("first")] }));
  await Promise.resolve();
  expect(state.toast).not.toHaveBeenCalled();

  registry.set(configAtomById("one"), { ...deliveryConfig, providers: [] });
  await Promise.resolve();
  expect(serverMocks.workItemsLive).toHaveBeenCalledTimes(1);

  registry.set(
    workItemsAtomById("one"),
    AsyncResult.success({ items: [item("first"), item("second")] }),
  );
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1));
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "Task second" }));
});

it("does not resubscribe approval alerts on unrelated server config updates", async () => {
  await using app = setup();
  const approvalConfig = {
    workItemDelivery: false,
    environment: { capabilities: { daxiangApprovalMonitor: true } },
    settings: {
      meituanIntegrationEnabled: true,
      daxiang: { approvalMonitor: { enabled: true } },
    },
  };
  registry.set(configAtomById("one"), approvalConfig);
  app.start();
  await vi.waitFor(() => expect(serverMocks.daxiangApproval).toHaveBeenCalledTimes(1));
  registry.set(configAtomById("one"), { ...approvalConfig, providers: [] });
  await Promise.resolve();
  expect(serverMocks.daxiangApproval).toHaveBeenCalledTimes(1);
  registry.set(configAtomById("one"), {
    ...approvalConfig,
    settings: { ...approvalConfig.settings, meituanDaxiangEnabled: false },
  });
  await Promise.resolve();
  expect(serverMocks.daxiangApproval).toHaveBeenCalledTimes(1);
});

it("notifies like the sidebar when the filtered project has not loaded", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["offline:/repo/elsewhere"] });
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
});

const sideChat = (latestTurn: (typeof thread)["latestTurn"], hasPendingApprovals = false) => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({ ...thread, id: "parent" }),
      {
        ...toV2ThreadShell({
          ...thread,
          id: "side-chat",
          title: "Side question",
          latestTurn,
          hasPendingApprovals,
        }),
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "parent",
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
  }),
});

it("silences excluded environments and ignores stale excluded IDs", async () => {
  await using app = setup();
  const titles = () => TestNotification.sent.map(({ title }) => title);
  app.start();

  // An active notification on "two" closes once "two" is excluded.
  state.shells.set(
    "two",
    shell({
      latestTurn: {
        turnId: "turn-two-1",
        state: "completed",
        completedAt: "2026-09-13T07:00:01.000Z",
      },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const twoNotification = TestNotification.sent[0]!;

  useUiStateStore.setState({
    sidebarExcludedEnvironmentIds: [EnvironmentId.make("two"), EnvironmentId.make("removed")],
  });
  expect(twoNotification.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Subsequent events from excluded "two" stay silent.
  state.shells.set(
    "two",
    shell({
      latestTurn: { turnId: "turn-two-2", state: "running", completedAt: null },
    }),
  );
  state.shells.set(
    "two",
    shell({
      latestTurn: {
        turnId: "turn-two-2",
        state: "completed",
        completedAt: "2026-09-13T07:00:05.000Z",
      },
    }),
  );
  await Promise.resolve();
  expect(TestNotification.sent).toHaveLength(1);

  // A stale excluded ID ("removed") must not silence live environment "one".
  state.shells.set(
    "one",
    shell({
      latestTurn: {
        turnId: "turn-one-1",
        state: "completed",
        completedAt: "2026-09-13T07:00:06.000Z",
      },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(titles()).toEqual(["Thread completed", "Thread completed"]);
  expect(state.badge).toHaveBeenLastCalledWith(1);
});

it.each([
  ["completed", "Thread completed"],
  ["error", "Thread failed"],
])("notifies once when a finished side chat's follow-up is %s offline", async (result, title) => {
  await using app = setup();
  const firstTurn = { turnId: "first", state: result, completedAt: "2026-09-13T07:00:01.000Z" };
  const first = sideChat(firstTurn);
  const followUp = sideChat({
    turnId: "follow-up",
    state: result,
    completedAt: "2026-09-13T07:05:00.000Z",
  });
  state.shells.set("one", sideChat(firstTurn, true));
  app.start();
  // Closing a request that hid the first result must not announce it.
  state.shells.set("one", first);
  state.shells.set("one", { ...first, status: "cached" });
  state.shells.set("one", followUp);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  state.shells.set("one", { ...followUp, status: "cached" });
  state.shells.set("one", followUp);
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual([title]);
});

it.each(["macOS notification", "toast"])(
  "closes a side chat's %s when its parent opens with it in the panel",
  async (surface) => {
    await using app = setup();
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      onNotificationBadgeClear: () => () => {},
      revealWindow: async () => {},
    });
    const parentRef = {
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("parent"),
    };
    useRightPanelStore.getState().openThread(parentRef, ThreadId.make("side-chat"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => useRightPanelStore.getState().removeThread(parentRef));
    state.inApp = true;
    focused = surface === "toast";
    state.toast.mockReturnValue("side-chat-toast");
    state.shells.set("one", sideChat(thread.latestTurn));
    app.start();
    app.openThread("one", "elsewhere");
    state.shells.set(
      "one",
      sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
    );
    const sent = () => (surface === "toast" ? state.toast.mock.calls : TestNotification.sent);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    focused = true;
    window.dispatchEvent(new Event("focus"));
    app.openThread("one", "parent");
    if (surface === "toast") expect(state.closeToast).toHaveBeenCalledWith("side-chat-toast");
    else expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  },
);

it.each([
  { label: "desktop notifications", mode: "notifications-and-sound", inApp: false, focused: false },
  { label: "in-app toasts", mode: "notifications-and-sound", inApp: true, focused: true },
] as const)(
  "silences main Bot routine completions while keeping escalations and attention alerts ($label)",
  async ({ mode, inApp, focused: appFocused }) => {
    await using app = setup();
    state.mode = mode;
    state.inApp = inApp;
    focused = appFocused;
    const botId = "bot:main";
    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestTurn: { turnId: "routine-1", state: "running", completedAt: null },
      }),
    );
    app.start();
    app.openThread("one", "other-thread");

    // Routine Bot completion stays completely silent (no toast, no sound, no OS notification, no badge).
    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestRunCompletionSilent: true,
        latestTurn: {
          turnId: "routine-1",
          state: "completed",
          completedAt: "2026-09-13T07:01:00.000Z",
        },
      }),
    );
    await getMessages();
    await Promise.resolve();
    expect(TestNotification.sent).toEqual([]);
    expect(state.toast).not.toHaveBeenCalled();
    expect(state.sound).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);

    // High-signal approval, input, failed, and escalation completion still notify normally.
    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestRunCompletionSilent: true,
        hasPendingApprovals: true,
        pendingRequestId: "bot-approval-1",
        latestTurn: {
          turnId: "routine-1",
          state: "completed",
          completedAt: "2026-09-13T07:01:00.000Z",
        },
      }),
    );
    const expectedCount = () =>
      inApp ? state.toast.mock.calls.length : TestNotification.sent.length;
    await vi.waitFor(() => expect(expectedCount()).toBe(1));

    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        hasPendingUserInput: true,
        pendingRequestId: "bot-input-1",
        latestTurn: { turnId: "esc-1", state: "running", completedAt: null },
      }),
    );
    await vi.waitFor(() => expect(expectedCount()).toBe(2));

    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestRunCompletionSilent: false,
        latestTurn: {
          turnId: "esc-1",
          state: "completed",
          completedAt: "2026-09-13T07:02:00.000Z",
        },
      }),
    );
    await vi.waitFor(() => expect(expectedCount()).toBe(3));

    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestRunCompletionSilent: false,
        latestTurn: {
          turnId: "fail-1",
          state: "error",
          completedAt: "2026-09-13T07:03:00.000Z",
        },
      }),
    );
    await vi.waitFor(() => expect(expectedCount()).toBe(4));
    expect(state.sound).toHaveBeenCalledTimes(4);
    const titles = inApp
      ? state.toast.mock.calls.map(([arg]) => (arg as { title: string }).title)
      : TestNotification.sent.map(({ title }) => title);
    expect(titles).toEqual([
      "Approval needed",
      "Input needed",
      "Thread completed",
      "Thread failed",
    ]);
  },
);

it("suppresses Bot toasts while on /bot and closes residual Bot toasts on entering /bot", async () => {
  await using app = setup();
  state.mode = "notifications";
  state.inApp = true;
  focused = true;
  const botId = ThreadId.make("bot:main");
  registry.set(configAtomById("one"), {
    workItemDelivery: false,
    environment: { capabilities: {} },
    settings: { botEnabled: true, botThreadId: botId },
  });
  state.toast.mockReturnValue("bot-toast-1");
  state.shells.set(
    "one",
    shell({
      id: botId,
      title: "Bot",
      latestTurn: { turnId: "esc-1", state: "running", completedAt: null },
    }),
  );
  app.start();
  app.openThread("one", "other-thread");

  // Away from /bot: escalation completion shows a toast.
  state.shells.set(
    "one",
    shell({
      id: botId,
      title: "Bot",
      latestRunCompletionSilent: false,
      latestTurn: {
        turnId: "esc-1",
        state: "completed",
        completedAt: "2026-09-13T07:01:00.000Z",
      },
    }),
  );
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1));

  // Navigating into /bot closes the residual Bot toast.
  app.openBotRoute({ env: "one" });
  expect(state.closeToast).toHaveBeenCalledWith("bot-toast-1");

  // Staying on /bot (brief, router view, or default env) suppresses new escalation toasts.
  for (const [index, search] of [{ env: "one" }, { env: "one", view: "router" }, {}].entries()) {
    app.openBotRoute(search);
    const turnId = `esc-active-${index}`;
    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestTurn: { turnId, state: "running", completedAt: null },
      }),
    );
    state.shells.set(
      "one",
      shell({
        id: botId,
        title: "Bot",
        latestRunCompletionSilent: false,
        latestTurn: {
          turnId,
          state: "completed",
          completedAt: `2026-09-13T07:0${index + 2}:00.000Z`,
        },
      }),
    );
    await getMessages();
    await Promise.resolve();
  }
  expect(state.toast).toHaveBeenCalledTimes(1);

  // Moving to /bot?view=ledger shows the escalation toast again, and returning to router closes it.
  state.toast.mockReturnValue("bot-toast-2");
  app.openBotRoute({ env: "one", view: "ledger" });
  state.shells.set(
    "one",
    shell({
      id: botId,
      title: "Bot",
      latestTurn: { turnId: "esc-ledger", state: "running", completedAt: null },
    }),
  );
  state.shells.set(
    "one",
    shell({
      id: botId,
      title: "Bot",
      latestRunCompletionSilent: false,
      latestTurn: {
        turnId: "esc-ledger",
        state: "completed",
        completedAt: "2026-09-13T07:09:00.000Z",
      },
    }),
  );
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(2));

  app.openBotRoute({ env: "one", view: "router" });
  expect(state.closeToast).toHaveBeenCalledWith("bot-toast-2");
});
