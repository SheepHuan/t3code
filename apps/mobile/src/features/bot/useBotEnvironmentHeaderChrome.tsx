import { DEFAULT_BOT_NAME } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { DEFAULT_BOT_NAME_MSG } from "./bot.logic";
import {
  summarizeOtherBotEnvironments,
  useBotEnvironmentSwitcherLabel,
  type BotEnvironmentHeaderChrome,
  type UseBotEnvironmentHeaderChromeInput,
} from "./botEnvironmentHeader.types";

export function useBotEnvironmentHeaderChrome({
  items,
  activeEnvironmentId,
  onSelectEnvironment,
}: UseBotEnvironmentHeaderChromeInput): BotEnvironmentHeaderChrome {
  const gt = useGT();
  const m = useMessages();
  const defaultBotName = m(DEFAULT_BOT_NAME_MSG);
  const summary = summarizeOtherBotEnvironments(items, activeEnvironmentId);
  const accessibilityLabel = useBotEnvironmentSwitcherLabel(summary);
  const { activeItem, otherPendingCount, otherHasDanger } = summary;
  if (items.length <= 1 || activeItem === null || accessibilityLabel === null) {
    return {};
  }

  const menuItems: AppBarMenuItem[] = items.map((item) => {
    const subtitleParts: string[] = [];
    if (
      item.botName !== DEFAULT_BOT_NAME &&
      item.botName !== defaultBotName &&
      item.botName !== item.label
    ) {
      subtitleParts.push(item.botName);
    }
    if (item.status.pendingCount > 0) {
      subtitleParts.push(gt`${{ count: item.status.pendingCount }} pending`);
    }
    if (item.status.tone === "offline") {
      subtitleParts.push(gt({ context: "bot machine switcher status" })`Offline`);
    } else if (item.status.tone === "danger") {
      subtitleParts.push(gt({ context: "bot machine switcher status" })`Error`);
    } else if (item.status.tone === "working" && item.status.pendingCount === 0) {
      subtitleParts.push(gt({ context: "bot machine switcher status" })`Active`);
    }
    return {
      id: item.environmentId,
      title: item.label,
      selected: item.environmentId === activeItem.environmentId,
      ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(" · ") } : {}),
      onPress: () => onSelectEnvironment(item.environmentId),
    };
  });

  return {
    pillMenu: {
      title: gt`Switch Bot machine`,
      label: activeItem.label,
      accessibilityLabel,
      dotTone: activeItem.status.tone,
      ...(otherPendingCount > 0 ? { badgeCount: otherPendingCount } : {}),
      ...(otherHasDanger ? { badgeDanger: true } : {}),
      items: menuItems,
    },
  };
}
