import type { NavigationState } from "@react-navigation/native";
import { androidWorkspaceNavigationState } from "../../../lib/android-workspace-navigation";
import {
  isSettingsRoute,
  settingsNavigationState,
  settingsOpenIn,
} from "../../settings/settings-navigation";
import { visibleNavigationTabs } from "./navigation-tab-order";
import type { WorkspaceTab } from "./workspace-tabs-state";
import { rememberedSettingsPage, workspaceSelectionsIn } from "./workspace-tab-navigation";

/** Settings joins the list tabs in the wide Android navigation rail. */
export type AndroidWorkspaceNavigationTab = WorkspaceTab | "settings";

const WORKSPACE_ROUTES = new Set(["Home", "Thread", "Bot", "PullRequest", "Issue", "Skills"]);

/**
 * Wide rails keep Settings pinned at the end. Both the Material bottom bar and the One UI floating
 * pill show all five primary tabs (New thread lives in the top bar so Workbench—and therefore
 * Settings—is never displaced).
 */
export function androidWorkspaceNavigationTabs(
  order: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  rail: boolean,
  _floating = false,
): readonly AndroidWorkspaceNavigationTab[] {
  if (rail) return [...visibleNavigationTabs(order, hidden, 5), "settings"];
  // Non-rail bars host Settings inside Workbench, so stale hidden prefs must never drop it.
  const effectiveHidden = hidden?.filter((tab) => tab !== "workbench");
  return visibleNavigationTabs(order, effectiveHidden, 5);
}

/** Clear native selection when the active destination (such as Settings) is not in the bar. */
export function androidWorkspaceSelectedTab(
  tabs: readonly AndroidWorkspaceNavigationTab[],
  selected: AndroidWorkspaceNavigationTab,
): AndroidWorkspaceNavigationTab | "" {
  return tabs.includes(selected) ? selected : "";
}

/** The Settings tab resets over Home alone so stale chat and PR history is dropped. */
export function androidWorkspaceTabNavigationState(
  state: NavigationState,
  tab: AndroidWorkspaceNavigationTab,
  columns = false,
) {
  const home = androidWorkspaceNavigationState(state);
  if (tab !== "settings") return home;
  const page = columns
    ? rememberedSettingsPage(workspaceSelectionsIn(state.routes, {}))
    : undefined;
  const current = state.routes.find((route) => route.name === page);
  return settingsNavigationState(state, page, current?.params);
}

/** Settings stays selected while one of its pages is the topmost workspace route. */
export function androidWorkspaceSettingsOpen(state: NavigationState): boolean {
  return settingsOpenIn(
    state.routes
      .slice(0, state.index + 1)
      .filter((route) => WORKSPACE_ROUTES.has(route.name) || isSettingsRoute(route.name)),
  );
}
