import { useGT } from "gt-react-native";
import { use, useCallback, useRef, useState, type ComponentProps } from "react";
import {
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import {
  androidHomeFabBottomClearance,
  androidHomeFabPosition,
  type AndroidHomeFabLayout as SharedAndroidHomeFabLayout,
} from "./AndroidHomeFab.shared";
import { useWorkspaceState } from "../../state/workspace";
import { FabScrollContext, FabSuppressionContext, FabTopContext } from "./FabScrollContext";
import { updateFabScroll } from "./fab-scroll";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import {
  WorkspaceTabsContext,
  useWorkspaceTabControls,
} from "../layout/workspace/WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsMetrics,
} from "../layout/workspace/floating-workspace-tabs";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";

export function AndroidHomeFabLayout(props: ComponentProps<typeof SharedAndroidHomeFabLayout>) {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const insets = useSafeAreaInsets();
  const { appearance, themeAppearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState<number | null>(null);
  const { state } = useWorkspaceState();
  const [expanded, setExpanded] = useState(true);
  const { scale, fabSize, iconSize } = useAndroidControlSizing();
  const enabledTabs = useEnabledNavigationTabs();
  const barWidth =
    layoutWidth === null ? undefined : floatingTabsBarWidth(layoutWidth, insets.left);
  const size = floatingTabsEnabled
    ? floatingTabsMetrics(Math.min(enabledTabs.length, 4), scale, fabSize, barWidth).height
    : fabSize;
  const workspace = useWorkspaceTabControls();
  const keyboardVisible = useSoftKeyboardShowing();
  const scrollState = useRef({ anchor: 0, expanded: true });
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const next = updateFabScroll(
      scrollState.current,
      contentOffset.y,
      contentSize.height - layoutMeasurement.height,
    );
    if (next.expanded !== scrollState.current.expanded) setExpanded(next.expanded);
    scrollState.current = next;
  };

  const parentAcquireSuppression = use(FabSuppressionContext);
  const [suppressedCount, setSuppressedCount] = useState(0);
  const acquireSuppression = useCallback(() => {
    let released = false;
    setSuppressedCount((count) => count + 1);
    return () => {
      if (released) return;
      released = true;
      setSuppressedCount((count) => Math.max(0, count - 1));
    };
  }, []);
  const suppressionContext = props.disabled ? parentAcquireSuppression : acquireSuppression;

  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const active = !props.disabled;
  const fabActive =
    active &&
    suppressedCount === 0 &&
    (!props.sidebar || floatingTabsEnabled) &&
    state.hasConnections;
  const showFab = fabActive && !keyboardVisible && layoutWidth !== null;
  const fabPosition = androidHomeFabPosition(insets.bottom, props.sidebar);
  const bottomClearance = androidHomeFabBottomClearance({
    floatingTabsEnabled,
    showFab,
    safeAreaBottom: insets.bottom,
    fabBottom: fabPosition.bottom,
    fabSize: size,
    floatingTabsBottom: FLOATING_TABS.bottom,
    floatingTabsEdge: FLOATING_TABS.edge,
  });
  const context =
    active && (floatingTabsEnabled || fabActive) && workspace
      ? { ...workspace, bottomClearance }
      : workspace;
  // Floating navigation already reports its row, FAB included, through bottomClearance.
  const fabTop = fabActive && !floatingTabsEnabled ? fabPosition.bottom + size : undefined;

  // Remount only the FAB when its font or pane changes to clear the cached expanded width.
  // Floating navigation shares this row; Material split views put New thread in the rail.
  return (
    <View className="flex-1" onLayout={(event) => setLayoutWidth(event.nativeEvent.layout.width)}>
      <WorkspaceTabsContext value={context}>
        <FabScrollContext value={onScroll}>
          <FabTopContext value={fabTop}>
            <FabSuppressionContext value={suppressionContext}>
              <SafeAreaInsetsContext value={insets}>{props.children}</SafeAreaInsetsContext>
            </FabSuppressionContext>
          </FabTopContext>
        </FabScrollContext>
      </WorkspaceTabsContext>
      {showFab && tabActive ? (
        <Pressable
          key={`${appearance.baseFontSize}:${fontScale}:${layoutWidth}`}
          accessibilityRole="button"
          accessibilityLabel={gt`New thread`}
          onPress={props.onStartNewTask}
          className="absolute flex-row items-center justify-center bg-foreground active:opacity-85"
          style={[
            {
              height: size,
              minWidth: size,
              borderRadius: 14,
              paddingHorizontal: !floatingTabsEnabled && expanded ? 16 : 0,
              gap: !floatingTabsEnabled && expanded ? 8 : 0,
              borderWidth: StyleSheet.hairlineWidth,
              elevation: 2,
              shadowColor: "#000000",
              shadowOpacity: themeAppearance === "dark" ? 0.28 : 0.1,
              shadowRadius: 6,
              shadowOffset: { width: 0, height: 2 },
            },
            floatingTabsEnabled
              ? { right: FLOATING_TABS.edge, bottom: insets.bottom + FLOATING_TABS.bottom }
              : fabPosition,
          ]}
        >
          <SymbolView
            name="square.and.pencil"
            size={Math.min(20, iconSize ?? 20)}
            tintColorClassName="accent-screen"
            type="monochrome"
          />
          {!floatingTabsEnabled && expanded ? (
            <Text numberOfLines={1} className="text-sm font-t3-semibold text-screen">
              {gt({ context: "compact button label, create a new thread" })`New`}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
    </View>
  );
}
