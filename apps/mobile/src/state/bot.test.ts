import {
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_PET_STYLE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type BotRouterOverviewSnapshot,
  type BotWatchdogSnapshot,
  type ServerSettings,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../persistence/mobile-preferences";

interface StubEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connectionState: string;
}

interface StubConfig {
  readonly environment: { readonly label: string };
  readonly settings: ServerSettings;
  readonly workItems?: boolean;
}

const overviewAtomsByEnv = new Map<
  EnvironmentId,
  Atom.Writable<AsyncResult.AsyncResult<BotRouterOverviewSnapshot | null, never>>
>();
const watchdogAtomsByEnv = new Map<
  EnvironmentId,
  Atom.Writable<AsyncResult.AsyncResult<BotWatchdogSnapshot | null, never>>
>();
const workItemsAtomsByEnv = new Map<
  EnvironmentId,
  Atom.Writable<AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<WorkItemSummary> }, never>>
>();
const workItemsSubscribedEnvs = new Set<EnvironmentId>();

function overviewAtomFor(environmentId: EnvironmentId) {
  const existing = overviewAtomsByEnv.get(environmentId);
  if (existing !== undefined) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<BotRouterOverviewSnapshot | null, never>>(
    AsyncResult.success(null),
  );
  overviewAtomsByEnv.set(environmentId, created);
  return created;
}

function watchdogAtomFor(environmentId: EnvironmentId) {
  const existing = watchdogAtomsByEnv.get(environmentId);
  if (existing !== undefined) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<BotWatchdogSnapshot | null, never>>(
    AsyncResult.success(null),
  );
  watchdogAtomsByEnv.set(environmentId, created);
  return created;
}

function workItemsAtomFor(environmentId: EnvironmentId) {
  workItemsSubscribedEnvs.add(environmentId);
  const existing = workItemsAtomsByEnv.get(environmentId);
  if (existing !== undefined) return existing;
  const created = Atom.make<
    AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<WorkItemSummary> }, never>
  >(AsyncResult.success({ items: [] }));
  workItemsAtomsByEnv.set(environmentId, created);
  return created;
}

// state/bot only reads these atoms, so stub them with writable atoms. This keeps the unit test off
// the connection runtime (and React Native) behind the real modules.
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: Atom.make(new Map<EnvironmentId, StubConfig>()),
    serverEnvironment: {
      botRouterOverview: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        overviewAtomFor(environmentId),
      botWatchdogSnapshot: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        watchdogAtomFor(environmentId),
      workItemsLive: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        workItemsAtomFor(environmentId),
    },
  };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: { environmentsAtom: Atom.make<ReadonlyArray<StubEnvironment>>([]) },
  };
});
vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success<Preferences>({})),
    saveMobilePreferences: {},
  };
});

import { reconcilePinnedBotTarget } from "../features/bot/bot.logic";
import { appAtomRegistry } from "./atom-registry";
import {
  activeBotEnabledAtom,
  activeBotNameAtom,
  activeBotPendingDecisionCount,
  activeBotPetStyleAtom,
  activeBotTargetAtom,
  activeBotTargetsAtom,
  allConnectedBotInboxAtom,
  allConnectedBotPendingCountAtom,
  allConnectedBotWatchdogsAtom,
  allConnectedBotWorkItemsAtom,
  botPetStyleOverrideAtom,
  effectiveWorkspaceBotEnvironmentIdAtom,
  preferredBotEnvironmentIdAtom,
  setPreferredBotEnvironmentId,
  syncWorkspaceBotEnvironmentId,
  workspaceBotEnvironmentIdAtom,
} from "./bot";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom } from "./server";
import { workspaceConnections } from "./workspace";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

// The mocked atoms carry broader real types than these tests need; narrow them to the writable
// shape so seeding state stays type-safe.
const environmentsAtom = workspaceConnections.environmentsAtom as unknown as Atom.Writable<
  ReadonlyArray<StubEnvironment>
>;
const serverConfigsAtom = environmentServerConfigsAtom as unknown as Atom.Writable<
  ReadonlyMap<EnvironmentId, StubConfig>
>;
const preferencesAtom = mobilePreferencesAtom as unknown as Atom.Writable<
  AsyncResult.AsyncResult<Preferences, never>
>;

// Control atom without keepAlive: proves the registry's 0ms idle sweep really runs
// under these fake timers, so the preferred atom's survival is not a false positive.
const collectedAtom = Atom.make<EnvironmentId | null>(null);

function configFor(
  label: string,
  settings: Partial<Pick<ServerSettings, "botEnabled" | "botName" | "botIcon" | "botPetStyle">>,
  options?: { readonly workItems?: boolean },
): StubConfig {
  return {
    environment: { label },
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    ...(options?.workItems !== undefined ? { workItems: options.workItems } : {}),
  };
}

function setOverview(
  environmentId: EnvironmentId,
  overview: BotRouterOverviewSnapshot | null,
): void {
  appAtomRegistry.set(overviewAtomFor(environmentId), AsyncResult.success(overview));
}

function setEnvironments(environments: ReadonlyArray<StubEnvironment>): void {
  appAtomRegistry.set(environmentsAtom, environments);
}

function setConfigs(configs: ReadonlyArray<readonly [EnvironmentId, StubConfig]>): void {
  appAtomRegistry.set(serverConfigsAtom, new Map(configs));
}

function setPersistedFilter(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(
    preferencesAtom,
    AsyncResult.success<Preferences>({
      threadListFilters: { environmentId, projectKey: null },
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.runAllTimers();
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  appAtomRegistry.set(workspaceBotEnvironmentIdAtom, undefined);
  appAtomRegistry.set(preferencesAtom, AsyncResult.success<Preferences>({}));
  appAtomRegistry.set(serverConfigsAtom, new Map());
  appAtomRegistry.set(environmentsAtom, []);
  for (const atom of overviewAtomsByEnv.values()) {
    appAtomRegistry.set(atom, AsyncResult.success(null));
  }
  for (const atom of watchdogAtomsByEnv.values()) {
    appAtomRegistry.set(atom, AsyncResult.success(null));
  }
  for (const atom of workItemsAtomsByEnv.values()) {
    appAtomRegistry.set(atom, AsyncResult.success({ items: [] }));
  }
  workItemsSubscribedEnvs.clear();
});

afterEach(() => {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  appAtomRegistry.set(workspaceBotEnvironmentIdAtom, undefined);
  vi.runAllTimers();
  vi.useRealTimers();
});

it("keeps the preferred environment across the idle sweep with no subscriber", () => {
  setPreferredBotEnvironmentId(envB);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // The registry removes unused nodes from a 0ms macro task; keepAlive must opt out.
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("keeps the preferred environment after a subscriber mounts and then unmounts", () => {
  setPreferredBotEnvironmentId(envB);
  // Mounting the Bot screen subscribes to the shared registry atom.
  const unmount = appAtomRegistry.mount(preferredBotEnvironmentIdAtom);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // Leaving the Bot page unsubscribes; the idle sweep must not reset the selection.
  unmount();
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("keeps the workspace environment across the idle sweep with no subscriber", () => {
  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(workspaceBotEnvironmentIdAtom)).toBe(envB);

  vi.runAllTimers();

  expect(appAtomRegistry.get(workspaceBotEnvironmentIdAtom)).toBe(envB);
});

it("resets an atom without keepAlive, proving the idle sweep is active", () => {
  appAtomRegistry.set(collectedAtom, envA);
  expect(appAtomRegistry.get(collectedAtom)).toBe(envA);

  vi.runAllTimers();

  expect(appAtomRegistry.get(collectedAtom)).toBeNull();
});

it("adopts the persisted Home environment filter on cold start", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPersistedFilter(envB);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("七喜");
});

it("releases the Bot screen's fallback once the persisted filter finishes loading", () => {
  appAtomRegistry.set(preferencesAtom, AsyncResult.initial<Preferences, never>());
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBeUndefined();

  setPersistedFilter(envB);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBe(envB);

  // A live Home filter keeps winning over the persisted one, including "all environments".
  syncWorkspaceBotEnvironmentId(envA);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBe(envA);
  syncWorkspaceBotEnvironmentId(null);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBeNull();
});

it("moves the cold-start Bot target to the persisted environment after preferences load", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  appAtomRegistry.set(preferencesAtom, AsyncResult.initial<Preferences, never>());
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);

  setPersistedFilter(envB);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
});

it("falls back to another Bot environment when the filter is cleared, ignoring a stale preference", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  // The persisted filter still names envB while the asynchronous save of "all environments" has
  // not landed yet.
  setPersistedFilter(envB);

  syncWorkspaceBotEnvironmentId(null);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");
});

it("does not flash the stale Bot environment when the filter selects one with Bot disabled", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
    { environmentId: envC, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
    [envC, configFor("无 Bot", { botEnabled: false })],
  ]);
  setPersistedFilter(envB);

  syncWorkspaceBotEnvironmentId(envC);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");
});

it("lets an explicit Bot override win, then degrades to the workspace environment", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPersistedFilter(envA);

  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  setPreferredBotEnvironmentId(envA);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);

  // Transient reconnects keep the selected Bot instead of bouncing to another host.
  setEnvironments([
    { environmentId: envA, connectionState: "reconnecting" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");

  // envA drops offline: the override no longer qualifies and the workspace environment takes over.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("七喜");

  // envA returns but has Bot disabled: the stale override still must not point the tab at it.
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: false })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  // Switching the Home filter clears the manual override.
  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBeNull();
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
});

it("lists only connected environments with Bot enabled", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
    { environmentId: envC, connectionState: "connecting" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: false })],
    [envC, configFor("未连接", { botEnabled: true, botName: "未连接" })],
  ]);

  expect(appAtomRegistry.get(activeBotTargetsAtom).map((target) => target.environmentId)).toEqual([
    envA,
  ]);
});

it("reports the default bot name and disabled state when no Bot is configured", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connecting" },
  ]);
  setConfigs([
    [envA, configFor("无 Bot", { botEnabled: false })],
    [envB, configFor("未连接", { botEnabled: false })],
  ]);

  expect(appAtomRegistry.get(activeBotTargetsAtom)).toEqual([]);
  expect(appAtomRegistry.get(activeBotTargetAtom)).toBeNull();
  expect(appAtomRegistry.get(activeBotEnabledAtom)).toBe(false);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe(DEFAULT_BOT_NAME);
});

it("keeps the configured Bot target while its environment is disconnected", () => {
  for (const connectionState of ["disconnected", "offline", "error", "connecting"]) {
    setEnvironments([{ environmentId: envA, connectionState }]);
    setConfigs([
      [envA, configFor("Gmac", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    ]);

    expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId, connectionState).toBe(envA);
    expect(appAtomRegistry.get(activeBotEnabledAtom), connectionState).toBe(true);
    expect(appAtomRegistry.get(activeBotNameAtom), connectionState).toBe("哈基米");
  }
});

it("keeps a disconnected preferred target over another configured host only after live targets", () => {
  setConfigs([
    [envA, configFor("Gmac", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("Gmac Air", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPreferredBotEnvironmentId(envA);

  // Another host connecting wins over the offline override, matching the live-first priority.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "reconnecting" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  // With every host offline the preferred one stays selected instead of dropping the Bot tab.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "error" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotEnabledAtom)).toBe(true);
});

it("keeps an open Bot screen pinned across disconnects and other hosts reconnecting", () => {
  const qixi = {
    environmentId: envB,
    label: "Gmac Air",
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
  };
  const hajimi = {
    environmentId: envA,
    label: "Gmac",
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
  };

  // Gmac Air drops offline while Gmac is online: stay on 七喜.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: { present: true, connectionState: "offline", config: undefined },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(qixi);

  // Explicit user switch moves to 哈基米.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: {
        present: true,
        connectionState: "connected",
        config: { environment: { label: "Gmac Air" }, settings: qixi.settings },
      },
      activeTarget: hajimi,
      explicitTarget: hajimi,
      selectionChanged: true,
    }),
  ).toBe(hajimi);

  // Removing the environment or disabling Bot while connected releases the pin.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: { present: false, connectionState: null, config: undefined },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(hajimi);
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: {
        present: true,
        connectionState: "connected",
        config: {
          environment: { label: "Gmac Air" },
          settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
        },
      },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(hajimi);
});

it("activeBotPendingDecisionCount counts only unresolved decision blockers, not updates", () => {
  expect(activeBotPendingDecisionCount(null)).toBe(0);
  expect(
    activeBotPendingDecisionCount({
      inboxItems: [
        {
          id: "approval:1",
          kind: "approval",
          resolvedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "mention:1",
          kind: "mention",
          resolvedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "approval:2",
          kind: "approval",
          resolvedAt: "2026-01-02T00:00:00Z",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    } as never),
  ).toBe(1);
});

it("resolves activeBotPetStyleAtom from environment settings, global override, and per-environment device override", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("Gmac", { botEnabled: true, botName: "Bot", botPetStyle: "pixel_cat" })],
    [envB, configFor("MacMini", { botEnabled: true, botName: "BotB", botPetStyle: "dewey" })],
  ]);

  expect(appAtomRegistry.get(botPetStyleOverrideAtom)).toBeNull();
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe("pixel_cat");

  appAtomRegistry.set(
    preferencesAtom,
    AsyncResult.success<Preferences>({ botPetStyleOverride: "dewey" }),
  );
  expect(appAtomRegistry.get(botPetStyleOverrideAtom)).toBe("dewey");
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe("dewey");

  // Per-environment override beats global device override for envA, while envB still uses global override.
  appAtomRegistry.set(
    preferencesAtom,
    AsyncResult.success<Preferences>({
      botPetStyleOverride: "dewey",
      botPetStyleOverridesByEnv: { [envA]: "custom:mochi" },
    }),
  );
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe("custom:mochi");
  setPreferredBotEnvironmentId(envB);
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe("dewey");
  setPreferredBotEnvironmentId(envA);

  appAtomRegistry.set(
    preferencesAtom,
    AsyncResult.success<Preferences>({ botPetStyleOverride: null }),
  );
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe("pixel_cat");

  setConfigs([
    [envA, configFor("Gmac", { botEnabled: false })],
    [envB, configFor("MacMini", { botEnabled: false })],
  ]);
  expect(appAtomRegistry.get(activeBotPetStyleAtom)).toBe(DEFAULT_BOT_PET_STYLE);
});

it("aggregates pending decisions across all connected Bot environments", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
    { environmentId: envC, connectionState: "offline" },
  ]);
  setConfigs([
    [envA, configFor("Machine A", { botEnabled: true, botName: "Alpha" })],
    [envB, configFor("Machine B", { botEnabled: true, botName: "Beta" })],
    [envC, configFor("Machine C", { botEnabled: true, botName: "Gamma" })],
  ]);
  setOverview(envA, {
    inboxItems: [
      {
        id: "approval:a1",
        kind: "approval",
        targetThreadId: null,
        targetTitle: "Run build on A",
        laneThreadId: null,
        summary: "",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: null,
      },
      {
        id: "mention:a1",
        kind: "mention",
        targetThreadId: null,
        targetTitle: "Noise on A",
        laneThreadId: null,
        summary: "",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:01Z",
        resolvedAt: null,
      },
    ],
    lanes: [],
  } as never);
  setOverview(envB, {
    inboxItems: [
      {
        id: "watchdog:b1",
        kind: "watchdog_circuit_open",
        targetThreadId: null,
        targetTitle: "Stalled job on B",
        laneThreadId: null,
        summary: "",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:02Z",
        resolvedAt: null,
      },
      {
        id: "approval:b2",
        kind: "approval",
        targetThreadId: null,
        targetTitle: "Deploy on B",
        laneThreadId: null,
        summary: "",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:03Z",
        resolvedAt: null,
      },
    ],
    lanes: [],
  } as never);
  setOverview(envC, {
    inboxItems: [
      {
        id: "approval:c1",
        kind: "approval",
        targetThreadId: null,
        targetTitle: "Offline item on C",
        laneThreadId: null,
        summary: "",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:04Z",
        resolvedAt: null,
      },
    ],
    lanes: [],
  } as never);

  const aggregated = appAtomRegistry.get(allConnectedBotInboxAtom);
  expect(appAtomRegistry.get(allConnectedBotPendingCountAtom)).toBe(3);
  expect(aggregated.totalPendingCount).toBe(3);
  expect(aggregated.hasDanger).toBe(true);
  expect(aggregated.byEnvironment.get(envA)?.pendingCount).toBe(1);
  expect(aggregated.byEnvironment.get(envB)?.pendingCount).toBe(2);
  expect(aggregated.byEnvironment.has(envC)).toBe(false);
});

it("aggregates connected watchdogs and skips workItemsLive on environments without workItems support", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("Machine A", { botEnabled: true }, { workItems: true })],
    [envB, configFor("Machine B", { botEnabled: true }, { workItems: false })],
  ]);
  const snapB = {
    enabled: true,
    botTarget: null,
    targets: [{ threadId: "t-b", healthStatus: "circuit_open" }],
    logs: [],
    updatedAt: "2026-01-01T00:00:00Z",
    tier1IntervalSeconds: 45,
  } as unknown as BotWatchdogSnapshot;
  appAtomRegistry.set(watchdogAtomFor(envB), AsyncResult.success(snapB));
  appAtomRegistry.set(
    workItemsAtomFor(envA),
    AsyncResult.success({
      items: [{ id: "wi:1", title: "Ship it" } as unknown as WorkItemSummary],
    }),
  );
  workItemsSubscribedEnvs.clear();

  const watchdogs = appAtomRegistry.get(allConnectedBotWatchdogsAtom);
  expect(watchdogs.get(envB)).toBe(snapB);

  const workItems = appAtomRegistry.get(allConnectedBotWorkItemsAtom);
  expect(workItems.get(envA)).toHaveLength(1);
  expect(workItems.has(envB)).toBe(false);
  expect(workItemsSubscribedEnvs.has(envA)).toBe(true);
  expect(workItemsSubscribedEnvs.has(envB)).toBe(false);
});
