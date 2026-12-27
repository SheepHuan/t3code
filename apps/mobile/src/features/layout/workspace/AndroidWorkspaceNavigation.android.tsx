import { NAVIGATION_TAB_LABELS, selectedNavigationTab } from "./navigation-tab-order";
import { requireNativeView } from "expo";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  Keyboard,
  Pressable,
  processColor,
  useWindowDimensions,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../../components/ui/useToolbarLayout";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { androidWorkspaceNavigationColors } from "./workspace-navigation-colors";
import {
  androidWorkspaceNavigationTabs,
  androidWorkspaceSelectedTab,
  androidWorkspaceTabNavigationState,
  type AndroidWorkspaceNavigationTab,
} from "./android-workspace-tabs";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useSoftKeyboardShowing } from "../../keyboard/useSoftKeyboardShowing";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import {
  NAVIGATION_TAB_ICONS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import {
  useActiveBotName,
  useActiveBotPendingCount,
  useActiveBotPetStyle,
} from "../../../state/bot";
import { BotPetIcon } from "../../bot/BotPetIcon";
import { formatBotTabBadgeCount } from "../../bot/bot.logic";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsMetrics,
  floatingTabsPositionStyle,
} from "./floating-workspace-tabs";

// Matches RAIL_WIDTH in the native rail.
export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;

// WeChat-style coral-red notification badge perched at the top-right corner of the Bot pet icon.
const BOT_TAB_BADGE_BG = "#FA5151";

const ANDROID_TAB_SYMBOLS: Readonly<Record<AndroidWorkspaceNavigationTab, AppSymbolName>> = {
  ...NAVIGATION_TAB_ICONS,
  settings: "gearshape",
};

interface NativeNavigationProps extends ViewProps {
  readonly rail: boolean;
  readonly floating: boolean;
  readonly tabs: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly tabTitles: Readonly<Record<string, string>>;
  readonly expandedTabTitles: Readonly<Record<string, string>>;
  readonly newThreadTitle: string;
  readonly selectedTab: AndroidWorkspaceNavigationTab | "";
  readonly dark: boolean;
  readonly textScale: number;
  readonly newEnabled: boolean;
  readonly botIcon?: string;
  readonly safeAreaTop: number;
  readonly safeAreaBottom: number;
  readonly headerHeight: number;
  readonly containerColor: number;
  readonly selectedColor: number;
  readonly indicatorColor: number;
  readonly unselectedColor: number;
  readonly actionColor: number;
  readonly actionContentColor: number;
  readonly onTabSelected: (
    event: NativeSyntheticEvent<{ readonly tab: AndroidWorkspaceNavigationTab }>,
  ) => void;
  readonly onNewThread: () => void;
  readonly onOverlayChange: (event: NativeSyntheticEvent<{ readonly overlay: boolean }>) => void;
}

const TAB_TITLES = {
  ...NAVIGATION_TAB_LABELS,
  requirements: msg({
    context: "compact Android navigation tab for the requirements board",
  })`Board`,
  settings: msg`Settings`,
};

const NativeNavigation = requireNativeView<NativeNavigationProps>("T3WorkspaceNavigation");

function nativeColor(value: string) {
  const color = processColor(value);
  return typeof color === "number" ? color : 0;
}

function BotTabCornerBadge({
  text,
  ringColor,
}: {
  readonly text: string;
  readonly ringColor: string;
}) {
  const multiChar = text.length > 1;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: -5,
        right: multiChar ? -12 : -8,
        minWidth: 18,
        height: 18,
        borderRadius: 9,
        paddingHorizontal: multiChar ? 4.5 : 0,
        backgroundColor: BOT_TAB_BADGE_BG,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1.5,
        borderColor: ringColor,
      }}
    >
      <Text
        allowFontScaling={false}
        style={{
          color: "#FFFFFF",
          fontSize: 10.5,
          lineHeight: 13,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
        }}
      >
        {text}
      </Text>
    </View>
  );
}

export function AndroidWorkspaceNavigation(props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
  /** The rail needs the whole workspace while it widens over the list. */
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  const t = useUiTranslation();
  const workspace = useWorkspaceTabs()!;
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botPetStyle = useActiveBotPetStyle();
  const botPendingCount = useActiveBotPendingCount();
  const botBadgeText = formatBotTabBadgeCount(botPendingCount);
  const botAccessibilityLabel =
    botPendingCount > 0
      ? gt`${plural(
          { count: botPendingCount },
          {
            one: part`${{ name: botName }}, ${{ count: botPendingCount }} needs your call`,
            other: part`${{ name: botName }}, ${{ count: botPendingCount }} need your call`,
          },
        )}`
      : botName;
  const root = useAndroidWorkspaceRoot();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const connectionState = useWorkspaceConnectionState();
  const keyboardVisible = useSoftKeyboardShowing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeAppearance, themeVariables: colors } = useAppearancePreferences();
  const { scale, fabSize } = useAndroidControlSizing();
  const window = useWindowDimensions();
  const rail = Boolean(props.rail);
  const floating = !rail && Boolean(props.floating);
  const tabs = androidWorkspaceNavigationTabs(order, hidden, rail, floating);
  const { containerColor, indicatorColor, selectedColor, unselectedColor } =
    androidWorkspaceNavigationColors(colors, rail, floating);
  const rootTopRouteName = root?.topRouteName;
  // The Bot page is a full-screen route, so the rail highlights it while it is on top.
  const selectedTab = androidWorkspaceSelectedTab(
    tabs,
    rail && rootTopRouteName === "Bot"
      ? "bot"
      : selectedNavigationTab(
          order,
          workspace.state.selectedTab,
          root?.settingsOpen ?? false,
          hidden,
          rail || !floating ? 5 : 4,
        ),
  );
  const showsCompose =
    !(root?.settingsOpen ?? false) &&
    workspace.state.selectedTab === "threads" &&
    connectionState.hasConnections;
  // FloatingWorkspaceTabs clears both safe-area edges when centered over the full window.
  const rightInset = floating && !showsCompose && props.paneWidth === undefined ? insets.right : 0;
  const barWidth = floatingTabsBarWidth(props.paneWidth ?? window.width, insets.left, rightInset);
  const metrics = floatingTabsMetrics(tabs.length, scale, fabSize, barWidth, props.fillWidth);
  if (!rail && keyboardVisible) return null;

  const handleSelectTab = (tab: AndroidWorkspaceNavigationTab) => {
    Keyboard.dismiss();
    // Bot is a full-screen route over the list, so Home keeps its list tab for Back.
    if (tab !== "settings" && tab !== "bot") workspace.dispatch({ type: "select", tab });
    // Reset the root stack even when a nested settings navigator has focus.
    // The provider renders inside the root stack's layout, so the container's root state is
    // that stack's current state.
    const rootState = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    // Between list tabs over Home alone the reset changes nothing, but its new state object
    // still re-renders every screen that reads focus.
    const alreadyHome =
      tab !== "settings" &&
      tab !== "bot" &&
      rootState?.routes.length === 1 &&
      rootState.routes[0]?.name === "Home";
    if (root && rootState && !alreadyHome) {
      navigation.dispatch({
        ...CommonActions.reset(
          androidWorkspaceTabNavigationState(rootState, tab, layout.usesSplitView),
        ),
        target: root.key,
      });
    }
    props.onSelect?.();
  };

  if (rail) {
    return (
      <View style={{ flex: 1 }}>
        <NativeNavigation
          rail
          floating={false}
          tabs={tabs}
          labels={{
            closeRail: t("Close navigation rail"),
            collapseRail: t("Collapse navigation rail"),
            expandRail: t("Expand navigation rail"),
          }}
          tabTitles={Object.fromEntries(
            tabs.map((tab) => [tab, tab === "bot" ? botName : m(TAB_TITLES[tab])]),
          )}
          expandedTabTitles={{
            bot: botAccessibilityLabel,
            requirements: m(NAVIGATION_TAB_LABELS.requirements),
            pullRequests: gt`Pull requests`,
          }}
          newThreadTitle={gt`New thread`}
          selectedTab={selectedTab}
          dark={themeAppearance === "dark"}
          textScale={scale}
          newEnabled={connectionState.hasConnections}
          botIcon="cat"
          safeAreaTop={toolbar.paddingTop}
          safeAreaBottom={insets.bottom}
          headerHeight={toolbar.height}
          containerColor={nativeColor(containerColor)}
          selectedColor={nativeColor(selectedColor)}
          indicatorColor={nativeColor(indicatorColor)}
          unselectedColor={nativeColor(unselectedColor)}
          actionColor={nativeColor(colors["--color-primary"])}
          actionContentColor={nativeColor(colors["--color-primary-foreground"])}
          onTabSelected={(event) => handleSelectTab(event.nativeEvent.tab)}
          onNewThread={() => {
            Keyboard.dismiss();
            props.onNewThread();
          }}
          onOverlayChange={(event) => props.onOverlayChange?.(event.nativeEvent.overlay)}
          style={{ flex: 1 }}
        />
      </View>
    );
  }

  if (floating) {
    const iconSize = Math.round(24 * scale);
    return (
      <View
        pointerEvents="box-none"
        style={floatingTabsPositionStyle({
          leftInset: insets.left,
          rightInset: props.sidebar ? 0 : insets.right,
          bottomInset: insets.bottom,
          showsCompose,
        })}
      >
        <View
          accessibilityRole="tablist"
          style={{
            width: metrics.pill,
            height: metrics.height,
            margin: FLOATING_TABS.shadow,
            borderRadius: metrics.height / 2,
            backgroundColor: containerColor,
            flexDirection: "row",
            alignItems: "center",
            padding: 4,
            elevation: 6,
            shadowColor: "#000000",
            shadowOpacity: themeAppearance === "dark" ? 0.35 : 0.14,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 3 },
          }}
        >
          {tabs.map((tab) => {
            const selected = selectedTab === tab;
            const tint = selected ? selectedColor : unselectedColor;
            const accessibilityLabel =
              tab === "bot"
                ? botAccessibilityLabel
                : tab === "pullRequests"
                  ? gt`Pull requests`
                  : m(TAB_TITLES[tab]);
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityLabel={accessibilityLabel}
                accessibilityState={{ selected }}
                onPress={() => handleSelectTab(tab)}
                style={{
                  flex: 1,
                  height: "100%",
                  borderRadius: metrics.height / 2,
                  backgroundColor: selected ? indicatorColor : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    position: "relative",
                    width: iconSize,
                    height: iconSize,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {tab === "bot" ? (
                    <BotPetIcon petStyle={botPetStyle} size={iconSize} color={tint} />
                  ) : (
                    <SymbolView name={ANDROID_TAB_SYMBOLS[tab]} size={iconSize} tintColor={tint} />
                  )}
                  {tab === "bot" && botBadgeText !== null ? (
                    <BotTabCornerBadge
                      text={botBadgeText}
                      ringColor={selected ? indicatorColor : containerColor}
                    />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }

  const barHeight = 80 * Math.max(1, scale);
  return (
    <View style={{ backgroundColor: containerColor, paddingBottom: insets.bottom }}>
      <View
        accessibilityRole="tablist"
        style={{
          height: barHeight,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        {tabs.map((tab) => {
          const selected = selectedTab === tab;
          const tint = selected ? selectedColor : unselectedColor;
          const label = tab === "bot" ? botName : m(TAB_TITLES[tab]);
          const accessibilityLabel =
            tab === "bot"
              ? botAccessibilityLabel
              : tab === "pullRequests"
                ? gt`Pull requests`
                : label;
          return (
            <Pressable
              key={tab}
              accessibilityRole="tab"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ selected }}
              onPress={() => handleSelectTab(tab)}
              style={{
                flex: 1,
                height: "100%",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
              }}
            >
              <View
                style={{
                  width: 64,
                  height: 32,
                  borderRadius: 16,
                  backgroundColor: selected ? indicatorColor : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    position: "relative",
                    width: 24,
                    height: 24,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {tab === "bot" ? (
                    <BotPetIcon petStyle={botPetStyle} size={24} color={tint} />
                  ) : (
                    <SymbolView name={ANDROID_TAB_SYMBOLS[tab]} size={24} tintColor={tint} />
                  )}
                  {tab === "bot" && botBadgeText !== null ? (
                    <BotTabCornerBadge
                      text={botBadgeText}
                      ringColor={selected ? indicatorColor : containerColor}
                    />
                  ) : null}
                </View>
              </View>
              <Text
                numberOfLines={1}
                style={{
                  color: tint,
                  fontSize: 12 * scale,
                  fontWeight: selected ? "600" : "500",
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function FloatingWorkspaceTabs(props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
}) {
  return <AndroidWorkspaceNavigation {...props} floating />;
}
