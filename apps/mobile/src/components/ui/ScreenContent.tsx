import type { ReactNode } from "react";
import { Platform, View, type LayoutChangeEvent } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";

const SURFACE_CLASS_NAMES = {
  sheet: "bg-screen",
  screen: "bg-screen",
  canvas: "bg-thread-canvas",
  drawer: "bg-drawer",
} as const;

/**
 * The body below a screen's AppBar. On Android it renders a flat seamless canvas matching the
 * screen background, with subtle hairline separation between split panes.
 */
export function ScreenContent({
  children,
  surface = "sheet",
  insetHorizontal,
  fitToContents = false,
  onLayout,
}: {
  readonly children: ReactNode;
  readonly surface?: keyof typeof SURFACE_CLASS_NAMES;
  /** Keeps split-view panes visually distinct when explicitly inset. */
  readonly insetHorizontal?: boolean;
  readonly fitToContents?: boolean;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  if (Platform.OS !== "android") {
    return onLayout ? (
      <View className="flex-1" onLayout={onLayout}>
        {children}
      </View>
    ) : (
      children
    );
  }

  const splitDetailBorder = layout.usesSplitView && !insetHorizontal && !fitToContents;
  return (
    <View
      className={`${fitToContents ? "shrink" : "flex-1"} ${SURFACE_CLASS_NAMES[surface]}${splitDetailBorder ? " border-l border-border-subtle" : ""}`}
      collapsable={false}
      onLayout={onLayout}
    >
      {children}
    </View>
  );
}
