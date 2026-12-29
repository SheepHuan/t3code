import { parseCustomBotPetId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { PixelRatio } from "react-native";
import { selectedNavigationTab, visibleNavigationTabs } from "./navigation-tab-order";
import { Toolbar } from "../../../components/ui/Toolbar";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import {
  useActiveBotName,
  useActiveBotPendingCount,
  useActiveBotPetStyle,
} from "../../../state/bot";
import { useCustomBotPetPack } from "../../../state/botPets";
import { formatBotTabBadgeCount } from "../../bot/bot.logic";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { workspaceBottomNavigationColors } from "./workspace-navigation-colors";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");
const BOT_PET_HAKIMI_ICON = require("../../../../assets/icons/bot-pet-hakimi.png");
const BOT_PET_DEWEY_ICON = require("../../../../assets/icons/bot-pet-dewey.png");
const BOT_PET_PIXEL_CAT_ICON = require("../../../../assets/icons/bot-pet-pixel-cat.png");

export function WorkspaceTabToolbarButtons() {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botPetStyle = useActiveBotPetStyle();
  const customBotPetPack = useCustomBotPetPack(parseCustomBotPetId(botPetStyle));
  const botPendingCount = useActiveBotPendingCount();
  const botBadgeValue = formatBotTabBadgeCount(botPendingCount);
  const botCustomNavIconUri = customBotPetPack?.nativeNavIconUri ?? null;
  const botToolbarIcon =
    botCustomNavIconUri !== null
      ? ({
          type: "image",
          source: {
            uri: botCustomNavIconUri,
            width: 24,
            height: 24,
            scale: PixelRatio.get(),
          },
          tinted: false,
        } as const)
      : botPetStyle === "dewey" || botPetStyle === "pixel_cat"
        ? ({
            type: "image",
            source: botPetStyle === "pixel_cat" ? BOT_PET_PIXEL_CAT_ICON : BOT_PET_DEWEY_ICON,
            tinted: true,
          } as const)
        : ({
            type: "image",
            source: BOT_PET_HAKIMI_ICON,
            tinted: false,
          } as const);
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
  const workspace = useWorkspaceTabs()!;
  const selectTab = useSelectWorkspaceTab();
  const selected = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
  );
  const { colors } = useControlTheme();
  const { selectedColor, unselectedColor } = workspaceBottomNavigationColors(colors);
  return (
    <>
      {visibleNavigationTabs(order, hidden).map((tab) => (
        <Toolbar.Button
          key={tab}
          identifier={`workspace-tab-${tab}`}
          accessibilityLabel={tab === "bot" ? botAccessibilityLabel : m(WORKSPACE_TAB_LABELS[tab])}
          badge={
            tab === "bot" && botBadgeValue !== null
              ? {
                  value: botBadgeValue,
                  style: {
                    backgroundColor: "#FA5151",
                    color: "#FFFFFF",
                  },
                }
              : undefined
          }
          icon={
            tab === "bot"
              ? botToolbarIcon
              : tab === "pullRequests"
                ? { type: "image", source: PULL_REQUEST_ICON, tinted: true }
                : tab === "issues"
                  ? { type: "image", source: ISSUE_ICON, tinted: true }
                  : NAVIGATION_TAB_ICONS[tab]
          }
          tintColor={selected === tab ? selectedColor : unselectedColor}
          onPress={() => selectTab(tab)}
        />
      ))}
      <Toolbar.Button
        identifier="workspace-tab-settings"
        accessibilityLabel={t("Settings")}
        icon="gearshape"
        tintColor={selected === "settings" ? selectedColor : unselectedColor}
        onPress={() => selectTab("settings")}
      />
    </>
  );
}

export function WorkspaceSectionToolbar() {
  const sidebarTabs = useSidebarWorkspaceTabs();
  return sidebarTabs === "toolbar" ? (
    <Toolbar placement="bottom">
      <WorkspaceTabToolbarButtons />
    </Toolbar>
  ) : null;
}
