import { act, createElement, useContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { FLOATING_TABS, floatingTabsMetrics } from "../layout/workspace/floating-workspace-tabs";
import {
  androidHomeFabBottomClearance,
  resolveHomeListBottomClearance,
} from "./AndroidHomeFab.shared";

const mocks = vi.hoisted(() => ({
  floatingTabs: false,
  insetsBottom: 0,
  enabledTabs: ["threads", "bot", "requirements", "pullRequests", "workbench"] as readonly string[],
}));

vi.mock("react-native", () => ({
  View: ({
    children,
    onLayout,
  }: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) => {
    if (onLayout) {
      queueMicrotask(() => onLayout({ nativeEvent: { layout: { width: 390 } } }));
    }
    return createElement("div", null, children);
  },
}));
vi.mock("react-native-safe-area-context", async () => {
  const React = await import("react");
  return {
    SafeAreaInsetsContext: React.createContext({ top: 0, right: 0, bottom: 0, left: 0 }),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: mocks.insetsBottom, left: 0 }),
  };
});
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, fabSize: 56, iconSize: 20 }),
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", async () => {
  const React = await import("react");
  const Context = React.createContext<{ readonly bottomClearance: number } | null>(null);
  return {
    WorkspaceTabsContext: Context,
    useWorkspaceTabControls: () => ({ bottomClearance: 0 }),
  };
});
vi.mock("../layout/workspace/navigation-tabs", () => ({
  useEnabledNavigationTabs: () => mocks.enabledTabs,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidFloatingTabs: () => mocks.floatingTabs,
}));

import { WorkspaceTabsContext } from "../layout/workspace/WorkspaceTabsContext";
import { AndroidHomeFabLayout } from "./AndroidHomeFab.android";

function Probe({ onClearance }: { readonly onClearance: (value: number | null) => void }) {
  const ctx = useContext(WorkspaceTabsContext);
  onClearance(ctx?.bottomClearance ?? null);
  return null;
}

describe("AndroidHomeFab bottom clearance", () => {
  it("never lets a 0 workspace bottomClearance suppress fallback clearance", () => {
    expect(resolveHomeListBottomClearance(0, 164)).toBe(164);
    expect(resolveHomeListBottomClearance(undefined, 164)).toBe(164);
    expect(resolveHomeListBottomClearance(88, 164)).toBe(88);
  });

  it("computes clearance for both floating tabs and standard Material nav", () => {
    expect(
      androidHomeFabBottomClearance({
        floatingTabsEnabled: true,
        showFab: false,
        safeAreaBottom: 24,
        fabBottom: 24,
        fabSize: 56,
        floatingTabsBottom: FLOATING_TABS.bottom,
        floatingTabsEdge: FLOATING_TABS.edge,
      }),
    ).toBe(24 + FLOATING_TABS.bottom + FLOATING_TABS.edge + 56);

    expect(
      androidHomeFabBottomClearance({
        floatingTabsEnabled: false,
        showFab: false,
        safeAreaBottom: 0,
        fabBottom: 16,
        fabSize: 56,
        floatingTabsBottom: FLOATING_TABS.bottom,
        floatingTabsEdge: FLOATING_TABS.edge,
      }),
    ).toBe(16);
  });

  it("renders no bottom overlay button under Material nav so Workbench is never occluded", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.floatingTabs = false;
    mocks.insetsBottom = 0;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      let capturedClearance: number | null = null;
      await act(async () => {
        root.render(
          <AndroidHomeFabLayout onStartNewTask={() => {}}>
            <Probe
              onClearance={(value) => {
                capturedClearance = value;
              }}
            />
          </AndroidHomeFabLayout>,
        );
      });
      expect(container.querySelector("button")).toBeNull();
      expect(capturedClearance).toBe(0);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("sizes floating tab clearance for all 5 visible tabs without rendering a bottom compose FAB", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.floatingTabs = true;
    mocks.insetsBottom = 20;
    mocks.enabledTabs = ["threads", "bot", "requirements", "pullRequests", "workbench"];
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      let capturedClearance: number | null = null;
      await act(async () => {
        root.render(
          <AndroidHomeFabLayout onStartNewTask={() => {}}>
            <Probe
              onClearance={(value) => {
                capturedClearance = value;
              }}
            />
          </AndroidHomeFabLayout>,
        );
      });
      const expectedHeight = floatingTabsMetrics(5, 1, 56, 390).height;
      expect(container.querySelector("button")).toBeNull();
      expect(capturedClearance).toBe(
        20 + FLOATING_TABS.bottom + FLOATING_TABS.edge + expectedHeight,
      );
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
