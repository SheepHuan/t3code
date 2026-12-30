import { useGT } from "gt-react-native";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useNavigation } from "@react-navigation/native";

import { useEffect } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { GlobalEnvironmentPill } from "../../../components/GlobalEnvironmentPickerSheet";
import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { appBarMenuItemsFromActions } from "../../../components/ui/menuActionItems";
import { useGlobalEnvironmentFilter } from "../../../state/global-environment-filter";
import { useWorkspaceState } from "../../../state/workspace";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import type { SharedSlotTab } from "./navigation-tab-order";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import type { PullRequestFilterMenu } from "../../pull-requests/PullRequestListFilters";
import { openSettings } from "../../settings/settings-navigation";
import { useOpenPullRequestReference } from "../../pull-requests/useOpenPullRequestReference";

/** Pull request and issue search share the thread list's Android header. */
export function ListSearchToolbar(props: {
  readonly tab: SharedSlotTab;
  readonly filters?: PullRequestFilterMenu | null;
  readonly onRequestVisibility?: () => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();

  const navigation = useNavigation();
  const { filters, tab: section } = props;
  const workspace = useWorkspaceTabControls()!;
  const { dispatch, getScrollOffset, recordScrollOffset, isTabActive } = workspace;
  const { onRequestVisibility } = props;
  const tab = useWorkspaceTabsSelector((state) => state.tabs[section])!;
  const searching = tab.searchMode !== "resting";
  const openPullRequestReference = useOpenPullRequestReference();
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const enabledEnvIds = workspaceEnvironments
    .filter((env) => env.isEnabled)
    .map((env) => env.environmentId);
  const globalEnvFilter = useGlobalEnvironmentFilter(enabledEnvIds);
  const showEnvPill = enabledEnvIds.length > 1 || globalEnvFilter.isFiltered;

  const openSearch = () => {
    onRequestVisibility?.();
    dispatch({
      type: "scroll",
      tab: section,
      offset: getScrollOffset(section),
    });
    dispatch({ type: "search", tab: section });
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);
  const closeSearch = () => {
    Keyboard.dismiss();
    recordScrollOffset(section, tab.searchEntryOffset);
    dispatch({ type: "cancel", tab: section });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close the list search on Android back
  useEffect(() => {
    if (!searching) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens stay mounted under a detail route or another tab,
      // so back only applies while this list is in front.
      const state = navigation.getState();
      if (!state || state.routes[state.index]?.name !== "Home" || !isTabActive(section))
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [searching, closeSearch, navigation, isTabActive, section]);

  const openEnvironments = () => openSettings(navigation, "SettingsEnvironments");
  const scope = filters?.scope;
  const sectionTitle =
    section === "issues"
      ? t("Issues")
      : gt({ context: "compact header title for pull requests tab" })`PR`;

  const hasActionId = (
    actions: ReadonlyArray<{
      readonly id?: string;
      readonly subactions?: ReadonlyArray<{ readonly id?: string }>;
    }>,
    id: string,
  ) =>
    actions.some(
      (action) =>
        action.id === id || (action.subactions?.some((child) => child.id === id) ?? false),
    );
  const includesProjectScope = filters ? hasActionId(filters.actions, "project-scope") : false;
  const includesSort = filters ? hasActionId(filters.actions, "sort") : false;
  const unifiedFilterActions = filters
    ? [
        ...(!includesProjectScope && scope?.project && scope.project.actions.length > 0
          ? [
              {
                id: "project-scope",
                title: scope.project.title,
                subtitle: scope.project.accessibilityValue,
                image: "folder",
                subactions: scope.project.actions,
              },
            ]
          : []),
        ...(!includesSort && filters.sortAction ? [filters.sortAction] : []),
        ...filters.actions,
      ]
    : [];

  return (
    <AppBar
      title={sectionTitle}
      titleContent={
        scope ? (
          <WorkspaceConnectionTitle
            grow
            keepBrand
            brand={
              <View className="min-w-0 shrink flex-row items-center gap-2">
                <Text
                  textRole="title"
                  numberOfLines={1}
                  className="font-t3-semibold text-foreground"
                >
                  {sectionTitle}
                </Text>
                {showEnvPill ? (
                  <GlobalEnvironmentPill compact onManageEnvironments={openEnvironments} />
                ) : null}
              </View>
            }
          />
        ) : (
          <WorkspaceBrandTitle
            accessibilityLabel={
              section === "issues" ? t("T3 Code, Issues") : t("T3 Code, Pull requests")
            }
            onOpenEnvironments={openEnvironments}
          />
        )
      }
      search={{
        value: tab.query,
        onChangeText: (query) => dispatch({ type: "query", tab: section, query }),
        onSubmit: () => {
          if (section === "pullRequests" && openPullRequestReference(tab.query))
            dispatch({ type: "query", tab: section, query: "" });
        },
        placeholder: section === "issues" ? t("Search issues") : t("Search pull requests"),
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        trailing: showEnvPill ? (
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <GlobalEnvironmentPill compact onManageEnvironments={openEnvironments} />
          </View>
        ) : undefined,
      }}
      menus={
        filters && unifiedFilterActions.length > 0
          ? [
              {
                title: section === "issues" ? t("Filter issues") : t("Filter pull requests"),
                icon: filters.customized
                  ? "line.3.horizontal.decrease.circle.fill"
                  : "line.3.horizontal.decrease.circle",
                items: appBarMenuItemsFromActions(unifiedFilterActions, filters.onSelect),
              },
            ]
          : undefined
      }
    />
  );
}
