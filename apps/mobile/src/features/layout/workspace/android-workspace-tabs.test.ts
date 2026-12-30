import type { NavigationState } from "@react-navigation/native";
import { describe, expect, it } from "vite-plus/test";
import {
  androidWorkspaceNavigationTabs,
  androidWorkspaceTabNavigationState,
} from "./android-workspace-tabs";
import {
  effectiveHiddenNavigationTabs,
  resolveSelectedNavigationTab,
} from "./navigation-tab-order";

const PRIMARY_TABS = ["threads", "bot", "requirements", "pullRequests", "workbench"] as const;

describe("android workspace navigation tabs", () => {
  it("shows all five primary tabs in the Material bottom bar", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, false, false)).toEqual(
      PRIMARY_TABS,
    );
  });

  it("shows all five primary tabs in the One UI floating pill so Workbench stays reachable", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, false, true)).toEqual(PRIMARY_TABS);
  });

  it("shows every primary tab plus pinned Settings in the wide rail", () => {
    expect(androidWorkspaceNavigationTabs(undefined, undefined, true)).toEqual([
      "threads",
      "bot",
      "requirements",
      "pullRequests",
      "workbench",
      "settings",
    ]);
  });

  it("leaves a disabled bot out of the Material bar and fills the slot with Workbench", () => {
    expect(androidWorkspaceNavigationTabs(undefined, ["bot"], false, false)).toEqual([
      "threads",
      "requirements",
      "pullRequests",
      "workbench",
    ]);
  });

  it("retains Workbench on non-rail bars and selection even when stale preferences hide workbench", () => {
    const effectiveHidden = effectiveHiddenNavigationTabs(["workbench"], "workbench", undefined, {
      botEnabled: true,
      requireWorkbench: true,
    });
    expect(effectiveHidden).not.toContain("workbench");
    expect(resolveSelectedNavigationTab(undefined, effectiveHidden, "workbench")).toBe("workbench");
    expect(androidWorkspaceNavigationTabs(undefined, ["workbench"], false, false)).toEqual(
      PRIMARY_TABS,
    );
    expect(androidWorkspaceNavigationTabs(undefined, ["workbench"], false, true)).toEqual(
      PRIMARY_TABS,
    );
  });
});

describe("android workspace tab navigation", () => {
  const state = (routes: NavigationState["routes"]) =>
    ({
      key: "root",
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      type: "stack",
      stale: false,
    }) as NavigationState;

  it("keeps Bot and Workbench inside Home so the bottom bar stays visible", () => {
    for (const tab of ["bot", "workbench"] as const) {
      const next = androidWorkspaceTabNavigationState(state([{ key: "home", name: "Home" }]), tab);
      expect(next.routes.map((route) => route.name)).toEqual(["Home"]);
      expect(next.index).toBe(0);
    }
  });

  it("resets back to Home when selecting Bot from another pushed route", () => {
    const bot = { key: "bot-screen", name: "Bot" };
    const next = androidWorkspaceTabNavigationState(
      state([{ key: "home", name: "Home" }, bot]),
      "bot",
    );
    expect(next.routes.map((route) => route.name)).toEqual(["Home"]);
    expect(next.index).toBe(0);
  });
});
