import { EnvironmentId } from "@t3tools/contracts";
import type { SidebarGroupBy, SidebarTagMembershipMode } from "@t3tools/contracts/settings";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarProps } from "../../../components/ui/AppBar.types";

const { windowDimensions, searchHistoryState, shelfPrefs, envFilterState } = vi.hoisted(() => ({
  windowDimensions: { width: 390, height: 640, fontScale: 1 },
  searchHistoryState: {
    queries: [] as ReadonlyArray<string>,
    clear: vi.fn(),
  },
  shelfPrefs: {
    workingShelfExpanded: true,
    snoozedShelfExpanded: false,
    settledShelfExpanded: false,
    sidebarGroupBy: "tag" as SidebarGroupBy,
    sidebarTagMembershipMode: "multi" as SidebarTagMembershipMode,
    toggleWorkingShelf: vi.fn(),
    toggleSnoozedShelf: vi.fn(),
    toggleSettledShelf: vi.fn(),
    setSidebarGroupBy: vi.fn(),
    setSidebarTagMembershipMode: vi.fn(),
  },
  envFilterState: {
    isFiltered: false,
    excludedEnvironmentIds: new Set<EnvironmentId>(),
  },
}));

vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Keyboard: { dismiss: vi.fn(), isVisible: () => false },
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  useWindowDimensions: () => windowDimensions,
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityState,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    accessibilityState?: { checked?: boolean; selected?: boolean; expanded?: boolean };
    onPress?: () => void;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-checked={accessibilityState?.checked}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({}),
  useNavigationState: () => true,
}));
vi.mock("../../../lib/useUiTranslation", () => ({ useUiTranslation: () => (s: string) => s }));
vi.mock("../../keyboard/hardwareKeyboardCommands", () => ({ useHardwareKeyboardCommand() {} }));
vi.mock("./WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => null,
  useWorkspaceTabsSelector: () => true,
}));
vi.mock("./WorkspaceBrandTitle", () => ({ WorkspaceBrandTitle: () => null }));
vi.mock("../../home/WorkspaceConnectionTitle", () => ({
  WorkspaceConnectionTitle: ({ brand }: { brand: ReactNode }) => brand,
}));
vi.mock("../../home/useThreadSearchHistory", () => ({
  useThreadSearchHistory: () => ({
    queries: searchHistoryState.queries,
    remember: vi.fn(),
    clear: searchHistoryState.clear,
    menu: null,
  }),
}));
vi.mock("../../../state/global-environment-filter", () => ({
  useGlobalEnvironmentFilter: () => ({
    excludedEnvironmentIds: envFilterState.excludedEnvironmentIds,
    visibleEnvironmentIds: [],
    selectedSingleEnvironmentId: null,
    isFiltered: envFilterState.isFiltered,
    setExcludedEnvironmentIds: vi.fn(),
    toggleEnvironmentId: vi.fn(),
    soloEnvironmentId: vi.fn(),
    selectSingleEnvironmentId: vi.fn(),
    clearEnvironmentFilter: vi.fn(),
  }),
}));
vi.mock("../../../components/GlobalEnvironmentPickerSheet", () => ({
  GlobalEnvironmentPill: ({ compact }: { compact?: boolean }) => (
    <button aria-label="Filter environments" data-compact={compact ? "true" : "false"}>
      All environments
    </button>
  ),
}));
vi.mock("../../threads/use-thread-list-shelf-preferences", () => ({
  useThreadListShelfPreferences: () => shelfPrefs,
}));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({
    open,
    title,
    children,
    onClose,
  }: {
    open?: boolean;
    title: string;
    children: ReactNode;
    onClose: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <button aria-label="Close sheet" onClick={onClose}>
          Close
        </button>
        {children}
      </div>
    ) : null,
}));
vi.mock("../../../components/ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../components/ui/AppBar", () => ({
  AppBar: ({ titleContent, search, trailing, actions }: AppBarProps) =>
    search?.active ? (
      <div>
        <div data-search-row="primary">
          <input aria-label={search.accessibilityLabel} value={search.value} readOnly />
        </div>
        <div data-search-row="secondary">{search.trailing}</div>
      </div>
    ) : (
      <div>
        {titleContent}
        {trailing}
        <button onClick={search?.onOpen}>Search</button>
        {actions?.map((action) => (
          <button
            key={action.accessibilityLabel}
            aria-label={action.accessibilityLabel}
            onClick={action.onPress}
          >
            {action.accessibilityLabel}
          </button>
        ))}
      </div>
    ),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    placeholder,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (text: string) => void;
    placeholder?: string;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("../../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-icon={name} />,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- mocking HomeFilterSheet's Sheet and global environment filter puts this legacy mocked harness two calls over its maxOccurrences cap.
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, buttonSize: 48, iconSize: 20 }),
}));

import { WorkspaceListHeader } from "./WorkspaceListHeader.android";

const studio = EnvironmentId.make("all");
const studioUrl = "http://127.0.0.1:25874/";
const longProject = "Project with a very long name for Android users on a narrow display";
const environments = [
  { environmentId: studio, label: "Studio", displayUrl: studioUrl },
  {
    environmentId: EnvironmentId.make("studio-copy"),
    label: "Studio",
    displayUrl: "http://10.0.2.2:15236/",
  },
];
const projects = [
  { key: "alpha", label: longProject },
  { key: "beta", label: "Beta" },
  { key: "remote", label: "Remote project" },
];

it("consolidates header filters into GlobalEnvironmentPill + 2-icon Filter/Search and sinks search chips", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  windowDimensions.fontScale = 1;
  envFilterState.isFiltered = false;
  const onProjectsChange = vi.fn();
  const onGroupByChange = vi.fn();
  const onMembershipModeChange = vi.fn();
  const onToggleSearchMessages = vi.fn();
  const onStartNewTask = vi.fn();

  function Probe({
    searching,
    envList = environments,
  }: {
    searching: boolean;
    envList?: ReadonlyArray<(typeof environments)[number]>;
  }) {
    const [keys, setKeys] = useState<ReadonlyArray<string>>(["alpha", "remote"]);
    const [groupBy, setGroupBy] = useState<SidebarGroupBy>("tag");
    const [membershipMode, setMembershipMode] = useState<SidebarTagMembershipMode>("multi");
    return (
      <WorkspaceListHeader
        accessibilityLabel="T3 Code, Threads"
        search={{
          value: searching ? "needle" : "",
          placeholder: "Search",
          accessibilityLabel: "Search threads",
          onChangeText() {},
        }}
        shelfCounts={{ working: 2, snoozed: 0, settled: 4 }}
        searchMessages
        onToggleSearchMessages={onToggleSearchMessages}
        onOpenEnvironments={() => {}}
        onStartNewTask={onStartNewTask}
        selection={{
          environments: envList,
          projects,
          selectedEnvironmentId: null,
          selectedProjectKeys: keys,
          hiddenProjectKeys: [],
          onEnvironmentChange() {},
          onProjectsChange: (value) => {
            onProjectsChange(value);
            setKeys(value);
          },
          viewOptions: {
            groupBy,
            membershipMode,
            onGroupByChange: (next) => {
              onGroupByChange(next);
              setGroupBy(next);
            },
            onMembershipModeChange: (next) => {
              onMembershipModeChange(next);
              setMembershipMode(next);
            },
          },
        }}
      />
    );
  }

  const rootElement = document.createElement("div");
  const root = createRoot(rootElement);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<Probe searching={false} />));

  const findButton = (label: string) =>
    [...rootElement.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
  const button = (label: string) => {
    const match = findButton(label);
    expect(match, label).toBeDefined();
    return match!;
  };
  const click = (label: string) => act(() => button(label).click());

  // Multi-environment header shows "T3 Code" + GlobalEnvironmentPill on the left and Filter & View + Search + New thread on the right (no overflow More).
  expect(rootElement.textContent).toContain("T3 Code");
  expect(button("Filter environments").textContent).toBe("All environments");
  expect(button("Filter and view")).toBeDefined();
  expect(button("Search")).toBeDefined();
  expect(button("New thread")).toBeDefined();
  click("New thread");
  expect(onStartNewTask).toHaveBeenCalledOnce();
  expect(findButton("More actions")).toBeUndefined();

  // Single-environment unfiltered header hides the environment pill and keeps the clean "T3 Code" brand title.
  act(() => root.render(<Probe searching={false} envList={environments.slice(0, 1)} />));
  expect(rootElement.textContent).toContain("T3 Code");
  expect(findButton("Filter environments")).toBeUndefined();

  // Open the unified HomeFilterSheet from the Filter & View button and verify shelfCounts + grouping + repositories.
  act(() => root.render(<Probe searching={false} />));
  click("Filter and view");
  const dialog = rootElement.querySelector('[role="dialog"]');
  expect(dialog?.getAttribute("aria-label")).toBe("Filters");
  expect(dialog?.textContent).toContain("Shown (2)");
  expect(dialog?.textContent).toContain("Hidden (4)");
  click("Repos");
  expect(onGroupByChange).toHaveBeenLastCalledWith("repository");
  click("Single-home");
  expect(onMembershipModeChange).toHaveBeenLastCalledWith("single");
  click("Beta");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["alpha", "beta", "remote"]);
  click("All repositories");
  expect(onProjectsChange).toHaveBeenLastCalledWith([]);
  click("Close sheet");
  expect(rootElement.querySelector('[role="dialog"]')).toBeNull();

  // Searching places the input on the primary row and compact scope + settled + message chips on the secondary row.
  act(() => root.render(<Probe searching />));
  expect(
    rootElement.querySelector('[data-search-row="primary"] input')?.getAttribute("value"),
  ).toBe("needle");
  expect(
    rootElement.querySelector('[data-search-row="secondary"] [data-compact="true"]'),
  ).not.toBeNull();
  click("Include settled");
  expect(shelfPrefs.toggleSettledShelf).toHaveBeenCalledOnce();
  click("Search messages");
  expect(onToggleSearchMessages).toHaveBeenCalledOnce();
});

it("shows flat recent search chips directly inside search mode when query is empty", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  windowDimensions.fontScale = 1;
  searchHistoryState.queries = ["checkpoint", "sidebar"];
  searchHistoryState.clear.mockReset();
  using _history = {
    [Symbol.dispose]: () => {
      searchHistoryState.queries = [];
    },
  };
  const onChangeText = vi.fn();
  const rootElement = document.createElement("div");
  const root = createRoot(rootElement);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <WorkspaceListHeader
        accessibilityLabel="T3 Code, Threads"
        search={{
          value: "",
          placeholder: "Search",
          accessibilityLabel: "Search threads",
          onChangeText,
        }}
        onOpenEnvironments={() => {}}
        selection={{
          environments,
          projects,
          selectedEnvironmentId: null,
          selectedProjectKeys: [],
          hiddenProjectKeys: [],
          onEnvironmentChange() {},
          onProjectsChange() {},
        }}
      />,
    ),
  );
  const button = (label: string) =>
    [...rootElement.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
  act(() => button("Search")?.click());
  expect(button("checkpoint")).toBeDefined();
  expect(button("sidebar")).toBeDefined();
  act(() => button("checkpoint")?.click());
  expect(onChangeText).toHaveBeenCalledWith("checkpoint");
  act(() => button("Clear search history")?.click());
  expect(searchHistoryState.clear).toHaveBeenCalledOnce();
});
