import { parseCustomBotPetId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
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
import { useActiveBotName, useActiveBotPetStyle } from "../../../state/bot";
import { useCustomBotPetPack } from "../../../state/botPets";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { workspaceBottomNavigationColors } from "./workspace-navigation-colors";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");
const BOT_PET_DEWEY_ICON = require("../../../../assets/icons/bot-pet-dewey.png");
const BOT_PET_PIXEL_CAT_ICON = require("../../../../assets/icons/bot-pet-pixel-cat.png");

export function WorkspaceTabToolbarButtons() {
  const t = useUiTranslation();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botPetStyle = useActiveBotPetStyle();
  const customBotPetPack = useCustomBotPetPack(parseCustomBotPetId(botPetStyle));
  const botToolbarIcon =
    customBotPetPack !== null &&
    customBotPetPack.format === "webp" &&
    customBotPetPack.byState.idle !== undefined
      ? ({
          type: "image",
          source: {
            uri: customBotPetPack.byState.idle,
            width: 24,
            height: 24,
            scale: PixelRatio.get(),
          },
          tinted: false,
        } as const)
      : ({
          type: "image",
          source: botPetStyle === "pixel_cat" ? BOT_PET_PIXEL_CAT_ICON : BOT_PET_DEWEY_ICON,
          tinted: true,
        } as const);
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
          accessibilityLabel={tab === "bot" ? botName : m(WORKSPACE_TAB_LABELS[tab])}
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
