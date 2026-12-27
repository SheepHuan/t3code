import { describe, expect, it } from "vite-plus/test";
import {
  botLaneThreadIdFor,
  EnvironmentId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";

import {
  isBotRouteLocationForThread,
  resolveActiveBotRouteThreadRef,
  resolveBotRouteLaneTarget,
  resolveBotThreadRoute,
} from "./botThreadRoute";

const ENV_A = EnvironmentId.make("env:a");
const ENV_B = EnvironmentId.make("env:b");
const BOT_THREAD = ThreadId.make("bot:router-1");
const OLD_BOT_THREAD = ThreadId.make("bot:router-old");
const TARGET_THREAD = ThreadId.make("thread:target-1");
const LANE_THREAD = botLaneThreadIdFor(TARGET_THREAD);

function config(overrides: Partial<Pick<ServerSettings, "botEnabled" | "botThreadId">> = {}): {
  readonly settings: Pick<ServerSettings, "botEnabled" | "botThreadId">;
} {
  return {
    settings: {
      botEnabled: true,
      botThreadId: BOT_THREAD,
      ...overrides,
    },
  };
}

describe("resolveBotThreadRoute", () => {
  it("routes the active Bot router thread to /bot?env=...", () => {
    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: BOT_THREAD },
        thread: { archivedAt: null, deletedAt: null },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs: new Map([[ENV_A, config()]]),
      }),
    ).toEqual({
      to: "/bot",
      search: { env: ENV_A },
    });
  });

  it("routes an active Bot supervision lane thread to /bot lanes view", () => {
    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: LANE_THREAD },
        thread: { archivedAt: null, deletedAt: null },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs: new Map([[ENV_A, config()]]),
      }),
    ).toEqual({
      to: "/bot",
      search: { env: ENV_A, view: "lanes", lane: TARGET_THREAD },
    });
  });

  it("keeps archived, deleted, disabled, disconnected, superseded, and ordinary threads off /bot", () => {
    const serverConfigs = new Map([
      [ENV_A, config()],
      [ENV_B, config({ botEnabled: false })],
    ]);

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: BOT_THREAD },
        thread: { archivedAt: "2026-12-23T10:00:00Z", deletedAt: null },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs,
      }),
    ).toBeNull();

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: LANE_THREAD },
        thread: { archivedAt: null, deletedAt: "2026-12-23T10:00:00Z" },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs,
      }),
    ).toBeNull();

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_B, threadId: BOT_THREAD },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        serverConfigs,
      }),
    ).toBeNull();

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: BOT_THREAD },
        connectedEnvironmentIds: [],
        serverConfigs,
      }),
    ).toBeNull();

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: OLD_BOT_THREAD },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs,
      }),
    ).toBeNull();

    expect(
      resolveBotThreadRoute({
        threadRef: { environmentId: ENV_A, threadId: TARGET_THREAD },
        connectedEnvironmentIds: [ENV_A],
        serverConfigs,
      }),
    ).toBeNull();
  });
});

describe("isBotRouteLocationForThread", () => {
  it("matches router and lane /bot locations to their pop-out thread", () => {
    const routerRoute = { to: "/bot", search: { env: ENV_A } } as const;
    const laneRoute = {
      to: "/bot",
      search: { env: ENV_A, view: "lanes", lane: TARGET_THREAD },
    } as const;

    expect(
      isBotRouteLocationForThread({ pathname: "/bot", search: { env: ENV_A } }, routerRoute),
    ).toBe(true);
    expect(
      isBotRouteLocationForThread(
        { pathname: "/bot", search: { env: ENV_A, view: "router" } },
        routerRoute,
      ),
    ).toBe(true);
    expect(
      isBotRouteLocationForThread(
        { pathname: "/bot", search: { env: ENV_A, view: "ledger" } },
        routerRoute,
      ),
    ).toBe(false);
    expect(
      isBotRouteLocationForThread(
        { pathname: "/bot", search: { env: ENV_A, view: "lanes", lane: TARGET_THREAD } },
        laneRoute,
      ),
    ).toBe(true);
    expect(
      isBotRouteLocationForThread(
        { pathname: "/bot", search: { env: ENV_A, view: "lanes", lane: LANE_THREAD } },
        laneRoute,
      ),
    ).toBe(true);
    expect(
      isBotRouteLocationForThread(
        { pathname: "/bot", search: { env: ENV_B, view: "lanes", lane: TARGET_THREAD } },
        laneRoute,
      ),
    ).toBe(false);
  });
});

describe("resolveActiveBotRouteThreadRef", () => {
  it("matches BotPage connected-environment fallback for /bot brief/router and ignores non-router views", () => {
    const configs = new Map([
      [ENV_A, config({ botEnabled: false })],
      [ENV_B, config()],
    ]);
    const readServerConfig = (envId: EnvironmentId) => configs.get(envId) ?? null;

    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: { env: ENV_B } },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_A,
        readServerConfig,
      }),
    ).toEqual({ environmentId: ENV_B, threadId: BOT_THREAD });

    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: { env: ENV_B, view: "router" } },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_A,
        readServerConfig,
      }),
    ).toEqual({ environmentId: ENV_B, threadId: BOT_THREAD });

    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: {} },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_A,
        readServerConfig,
      }),
    ).toEqual({ environmentId: ENV_B, threadId: BOT_THREAD });

    // Stale ?env= pointing at a Bot-disabled or disconnected env falls back like BotPage.
    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: { env: ENV_A } },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_B,
        readServerConfig,
      }),
    ).toEqual({ environmentId: ENV_B, threadId: BOT_THREAD });

    // Disconnected primary with cached botEnabled: true must not shadow connected ENV_B.
    const cachedDisconnected = new Map([
      [ENV_A, config({ botThreadId: OLD_BOT_THREAD })],
      [ENV_B, config()],
    ]);
    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: {} },
        connectedEnvironmentIds: [ENV_B],
        primaryEnvironmentId: ENV_A,
        readServerConfig: (envId) => cachedDisconnected.get(envId) ?? null,
      }),
    ).toEqual({ environmentId: ENV_B, threadId: BOT_THREAD });

    // Initializing Bot (botEnabled: true, botThreadId: null) stays selected instead of shadowing ENV_B.
    const initializingPrimary = new Map([
      [ENV_A, config({ botThreadId: null })],
      [ENV_B, config()],
    ]);
    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: { env: ENV_A } },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_A,
        readServerConfig: (envId) => initializingPrimary.get(envId) ?? null,
      }),
    ).toBeNull();

    expect(
      resolveActiveBotRouteThreadRef({
        location: { pathname: "/bot", search: { env: ENV_B, view: "ledger" } },
        connectedEnvironmentIds: [ENV_A, ENV_B],
        primaryEnvironmentId: ENV_B,
        readServerConfig,
      }),
    ).toBeNull();
  });
});

describe("resolveBotRouteLaneTarget", () => {
  const OTHER_THREAD = ThreadId.make("thread:other");

  it("keeps a requested lane while overview or off-shell lane family is loading, or while its lane exists", () => {
    expect(
      resolveBotRouteLaneTarget({
        normalizedLane: TARGET_THREAD,
        overviewLoaded: false,
        lanes: [],
        requestedLaneExists: false,
        requestedLanePending: false,
      }),
    ).toBe(TARGET_THREAD);

    expect(
      resolveBotRouteLaneTarget({
        normalizedLane: TARGET_THREAD,
        overviewLoaded: true,
        lanes: [{ targetThreadId: OTHER_THREAD }],
        requestedLaneExists: true,
        requestedLanePending: false,
      }),
    ).toBe(TARGET_THREAD);

    expect(
      resolveBotRouteLaneTarget({
        normalizedLane: TARGET_THREAD,
        overviewLoaded: true,
        lanes: [{ targetThreadId: OTHER_THREAD }],
        requestedLaneExists: false,
        requestedLanePending: true,
      }),
    ).toBe(TARGET_THREAD);
  });

  it("falls back to the first active lane once overview and family lookup settle without finding it", () => {
    expect(
      resolveBotRouteLaneTarget({
        normalizedLane: TARGET_THREAD,
        overviewLoaded: true,
        lanes: [{ targetThreadId: OTHER_THREAD }],
        requestedLaneExists: false,
        requestedLanePending: false,
      }),
    ).toBe(OTHER_THREAD);

    expect(
      resolveBotRouteLaneTarget({
        normalizedLane: TARGET_THREAD,
        overviewLoaded: true,
        lanes: [],
        requestedLaneExists: false,
        requestedLanePending: false,
      }),
    ).toBeNull();
  });
});
