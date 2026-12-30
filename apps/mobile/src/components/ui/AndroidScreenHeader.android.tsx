import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppActivityIndicator } from "./AppActivityIndicator";
import {
  Column,
  IconButton as ComposeIconButton,
  Text as NativeText,
  RNHostView,
  TopAppBar,
} from "@expo/ui/jetpack-compose";
import {
  fillMaxWidth,
  height as composeHeight,
  semantics,
  size as composeSize,
} from "@expo/ui/jetpack-compose/modifiers";

import { use, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AndroidSheetGrabber } from "./AndroidSheetGrabber.android";
import { NativeThemeHost } from "./NativeThemeHost.android";
import { IconButton } from "./IconButton";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { createAndroidHeaderOverflow, splitAndroidHeaderControls } from "./headerMenu.android";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";
import type { AppBarAction, AppBarMenu } from "./AppBar.types";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { useToolbarLayout } from "./useToolbarLayout";
import { useControlTheme } from "./useControlTheme";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";

// Material TopAppBar's navigation, title and actions have 4dp slot insets.
const APP_BAR_SLOT_INSETS = 16;

export function FlatNativeAppBar(props: {
  readonly title: ReactElement;
  readonly navigationIcon?: ReactElement;
  readonly actions?: ReactElement;
  readonly nativeActions?: ReactElement;
}) {
  const { colors } = useControlTheme();
  const layout = useToolbarLayout();
  return (
    <NativeThemeHost style={{ width: "100%", height: layout.height }}>
      <TopAppBar
        windowInsets={{}}
        modifiers={[fillMaxWidth(), composeHeight(layout.height)]}
        colors={{
          containerColor: colors["--color-screen"],
          titleContentColor: colors["--color-foreground"],
          navigationIconContentColor: colors["--color-foreground"],
          actionIconContentColor: colors["--color-foreground"],
        }}
      >
        <TopAppBar.Title>{props.title}</TopAppBar.Title>
        {props.navigationIcon ? (
          <TopAppBar.NavigationIcon>
            <RNHostView matchContents>{props.navigationIcon}</RNHostView>
          </TopAppBar.NavigationIcon>
        ) : null}
        {props.actions || props.nativeActions ? (
          <TopAppBar.Actions>
            {props.nativeActions}
            {props.actions ? <RNHostView matchContents>{props.actions}</RNHostView> : null}
          </TopAppBar.Actions>
        ) : null}
      </TopAppBar>
    </NativeThemeHost>
  );
}

export function AndroidHeaderIconButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly iconScale?: number;
}) {
  return (
    <IconButton {...props} iconScale={props.iconScale} tintColorClassName="accent-foreground" />
  );
}

export function AndroidHeaderMenuButton({ menu }: { readonly menu: AppBarMenu }) {
  const { themeAppearance } = useAppearancePreferences();
  const { colors } = useControlTheme();
  const { iconSize, buttonSize } = useAndroidControlSizing();
  const menuIconName = typeof menu.icon === "string" ? menu.icon : menu.icon.ios;
  const activeFilterDot =
    menu.statusDot === undefined && menuIconName === "line.3.horizontal.decrease.circle.fill";
  const hasCustomButton =
    menu.customIcon !== undefined || menu.statusDot !== undefined || menu.onLongPress !== undefined;
  const dotColor =
    menu.statusDot === "active"
      ? themeAppearance === "dark"
        ? "#34d399"
        : "#059669"
      : colors["--color-icon-muted"];
  const accessibilityLabel = menu.status ? `${menu.title}, ${menu.status}` : menu.title;

  return (
    <AndroidAnchoredMenu
      actions={menuActionsFromAppBarItems(menu.items)}
      title={menu.status ?? menu.title}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(menu.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      {(open) =>
        hasCustomButton ? (
          <View accessible={false} style={{ width: buttonSize, height: buttonSize }}>
            {menu.onLongPress ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={accessibilityLabel}
                accessibilityActions={[{ name: "longpress" }]}
                onAccessibilityAction={(event) => {
                  if (event.nativeEvent.actionName === "longpress") menu.onLongPress?.();
                }}
                onPress={open}
                onLongPress={menu.onLongPress}
                android_ripple={{ borderless: true, radius: Math.round(buttonSize / 2) }}
                style={{ width: buttonSize, height: buttonSize }}
              />
            ) : (
              <NativeThemeHost
                ignoreSafeAreaKeyboardInsets
                style={{ width: buttonSize, height: buttonSize }}
              >
                <ComposeIconButton
                  onClick={open}
                  modifiers={[
                    composeSize(buttonSize, buttonSize),
                    semantics({ contentDescription: accessibilityLabel }),
                  ]}
                >
                  {null}
                </ComposeIconButton>
              </NativeThemeHost>
            )}
            <View
              pointerEvents="none"
              accessible={false}
              importantForAccessibility="no-hide-descendants"
              className="absolute inset-0 items-center justify-center"
            >
              <View className="relative items-center justify-center">
                {menu.customIcon ? (
                  menu.customIcon({
                    size: iconSize,
                    color: colors["--color-foreground"],
                  })
                ) : (
                  <SymbolView
                    name={menu.icon}
                    size={iconSize}
                    tintColorClassName="accent-foreground"
                    type="monochrome"
                  />
                )}
                {menu.statusDot !== undefined ? (
                  <View
                    style={{
                      position: "absolute",
                      top: -2,
                      right: -3,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: dotColor,
                      borderWidth: 1.5,
                      borderColor: colors["--color-screen"],
                    }}
                  />
                ) : null}
              </View>
            </View>
          </View>
        ) : (
          <View className="relative">
            <AndroidHeaderIconButton
              accessibilityLabel={menu.title}
              icon={menu.icon}
              onPress={open}
            />
            {activeFilterDot ? (
              <View
                pointerEvents="none"
                className="absolute right-2.5 top-2.5 size-2 rounded-full bg-foreground"
              />
            ) : null}
          </View>
        )
      }
    </AndroidAnchoredMenu>
  );
}

export function AndroidScreenHeader(props: {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly subtitle?: string | null;
  readonly subtitleAccent?: boolean;
  readonly actions?: ReadonlyArray<AppBarAction>;
  readonly menus?: ReadonlyArray<AppBarMenu>;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBack?: () => void;
  readonly embedded?: boolean;
}) {
  const t = useUiTranslation();

  const { colors } = useControlTheme();
  const { fontFamilies } = useAppearancePreferences();
  const titleTypography = useScaledTextRole("title");
  const subtitleTypography = useScaledTextRole("label");
  const { scale, buttonSize } = useAndroidControlSizing();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const inFormSheet = use(RoutedFormSheetContext);
  const { paddingTop, paddingBottom } = useToolbarLayout(props.embedded || inFormSheet);
  const [headerWidth, setHeaderWidth] = useState(0);
  const [navigationWidth, setNavigationWidth] = useState<number | null>(null);
  const [trailingWidth, setTrailingWidth] = useState<number | null>(null);
  const hasNavigation = Boolean(props.onBack || props.leading);
  const availableWidth =
    headerWidth -
    (hasNavigation ? (navigationWidth ?? buttonSize) : 0) -
    (props.trailing ? (trailingWidth ?? buttonSize) : 0) -
    APP_BAR_SLOT_INSETS;
  const { visibleActions, visibleMenus, overflowActions, overflowMenus } =
    splitAndroidHeaderControls(props.actions ?? [], props.menus ?? [], {
      availableWidth,
      titleFontSize: titleTypography.fontSize * fontScale,
      buttonWidth: buttonSize,
      windowWidth,
    });
  const overflow =
    overflowActions.length > 0 || overflowMenus.length > 0
      ? createAndroidHeaderOverflow(overflowActions, overflowMenus)
      : null;

  return (
    <View
      onLayout={(event) => setHeaderWidth(event.nativeEvent.layout.width)}
      className="border-b border-border-subtle bg-screen"
      style={{ paddingTop, paddingBottom }}
    >
      {inFormSheet ? <AndroidSheetGrabber /> : null}
      <FlatNativeAppBar
        navigationIcon={
          hasNavigation ? (
            <View
              collapsable={false}
              className="flex-row items-center"
              onLayout={(event) => setNavigationWidth(event.nativeEvent.layout.width)}
            >
              {props.onBack ? (
                <IconButton
                  accessibilityLabel={t("Navigate up")}
                  icon="arrow.left"
                  tintColorClassName="accent-foreground"
                  onPress={props.onBack}
                />
              ) : null}

              {props.leading}
            </View>
          ) : undefined
        }
        title={
          props.titleContent ? (
            <RNHostView matchContents={{ vertical: true }}>
              <View collapsable={false}>{props.titleContent}</View>
            </RNHostView>
          ) : !props.subtitle ? (
            <NativeText
              color={colors["--color-foreground"]}
              maxLines={1}
              overflow="ellipsis"
              style={{ ...titleTypography, fontFamily: fontFamilies.semibold, fontWeight: "600" }}
            >
              {props.title}
            </NativeText>
          ) : (
            <Column horizontalAlignment="start" verticalArrangement={{ spacedBy: 4 * scale }}>
              <NativeText
                color={colors["--color-foreground"]}
                maxLines={1}
                overflow="ellipsis"
                style={{ ...titleTypography, fontFamily: fontFamilies.semibold, fontWeight: "600" }}
              >
                {props.title}
              </NativeText>
              {props.subtitle ? (
                <NativeText
                  color={
                    props.subtitleAccent
                      ? colors["--color-primary-text"]
                      : colors["--color-foreground-muted"]
                  }
                  maxLines={1}
                  overflow="ellipsis"
                  style={subtitleTypography}
                >
                  {props.subtitle}
                </NativeText>
              ) : null}
            </Column>
          )
        }
        actions={
          visibleActions.length > 0 || visibleMenus.length > 0 || overflow || props.trailing ? (
            <View collapsable={false} className="flex-row items-center">
              {visibleActions.map((action) =>
                action.loading ? (
                  <View
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    className="items-center justify-center"
                    style={{ width: buttonSize, height: buttonSize }}
                  >
                    <AppActivityIndicator colorClassName="accent-foreground" />
                  </View>
                ) : (
                  <AndroidHeaderIconButton
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    disabled={action.disabled}
                    selected={action.selected}
                    icon={action.icon}
                    iconScale={action.iconScale}
                    onPress={action.onPress}
                  />
                ),
              )}
              {visibleMenus.map((menu) => (
                <AndroidHeaderMenuButton key={menu.title} menu={menu} />
              ))}
              {overflow ? (
                <AndroidAnchoredMenu
                  actions={overflow.actions}
                  onPressAction={({ nativeEvent }) => overflow.select(nativeEvent.event)}
                >
                  {(open) => (
                    <AndroidHeaderIconButton
                      accessibilityLabel={t("More actions")}
                      icon="ellipsis"
                      onPress={open}
                    />
                  )}
                </AndroidAnchoredMenu>
              ) : null}
              {props.trailing ? (
                <View
                  className="flex-row items-center"
                  onLayout={(event) => setTrailingWidth(event.nativeEvent.layout.width)}
                >
                  {props.trailing}
                </View>
              ) : null}
            </View>
          ) : undefined
        }
      />
    </View>
  );
}
