import { use, useState, type ComponentProps } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  androidHomeFabBottomClearance,
  type AndroidHomeFabLayout as SharedAndroidHomeFabLayout,
} from "./AndroidHomeFab.shared";
import { FabScrollContext, FabSuppressionContext, FabTopContext } from "./FabScrollContext";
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
import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";

export function AndroidHomeFabLayout(props: ComponentProps<typeof SharedAndroidHomeFabLayout>) {
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const insets = useSafeAreaInsets();
  const [layoutWidth, setLayoutWidth] = useState<number | null>(null);
  const { scale, fabSize } = useAndroidControlSizing();
  const enabledTabs = useEnabledNavigationTabs();
  const barWidth =
    layoutWidth === null ? undefined : floatingTabsBarWidth(layoutWidth, insets.left);
  const size = floatingTabsEnabled
    ? floatingTabsMetrics(Math.min(enabledTabs.length, 5), scale, fabSize, barWidth).height
    : fabSize;
  const workspace = useWorkspaceTabControls();
  const parentAcquireSuppression = use(FabSuppressionContext);

  const active = !props.disabled;
  const bottomClearance = androidHomeFabBottomClearance({
    floatingTabsEnabled,
    showFab: false,
    safeAreaBottom: insets.bottom,
    fabBottom: insets.bottom,
    fabSize: size,
    floatingTabsBottom: FLOATING_TABS.bottom,
    floatingTabsEdge: FLOATING_TABS.edge,
  });
  const context =
    active && floatingTabsEnabled && workspace ? { ...workspace, bottomClearance } : workspace;

  // New thread lives in the top bar (and Material split rail) so nothing at the bottom can occlude Workbench.
  return (
    <View className="flex-1" onLayout={(event) => setLayoutWidth(event.nativeEvent.layout.width)}>
      <WorkspaceTabsContext value={context}>
        <FabScrollContext value={undefined}>
          <FabTopContext value={undefined}>
            <FabSuppressionContext value={parentAcquireSuppression}>
              <SafeAreaInsetsContext value={insets}>{props.children}</SafeAreaInsetsContext>
            </FabSuppressionContext>
          </FabTopContext>
        </FabScrollContext>
      </WorkspaceTabsContext>
    </View>
  );
}
