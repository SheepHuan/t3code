// Keep the native drawing inset out of the visible size and edge margins.
export const FLOATING_TABS = { edge: 16, bottom: 6, gap: 12, shadow: 8 };

export function floatingTabsBarWidth(paneWidth: number, leftInset: number, rightInset = 0) {
  return (
    paneWidth -
    (Math.max(leftInset, FLOATING_TABS.edge) - FLOATING_TABS.edge) -
    (Math.max(rightInset, FLOATING_TABS.edge) - FLOATING_TABS.edge)
  );
}

export function floatingTabsMetrics(
  count: number,
  scale: number,
  fabSize: number,
  paneWidth?: number,
  fillWidth = false,
  besideCompose = false,
) {
  const unit = Math.max(1, scale);
  const spacing = besideCompose
    ? 2 * FLOATING_TABS.edge + FLOATING_TABS.gap
    : 2 * FLOATING_TABS.edge;
  const slots = Math.max(1, besideCompose ? count + 1 : count);
  // Share width evenly when space is tight, retaining Android's 48dp touch target.
  const height =
    paneWidth === undefined
      ? fabSize
      : Math.max(48, Math.min(fabSize, (paneWidth - spacing) / slots));
  const reserved = besideCompose ? spacing + height : spacing;
  const room = paneWidth === undefined ? count * 60 * unit : paneWidth - reserved;
  return {
    pill: Math.max(0, fillWidth ? room : Math.min(count * 72 * unit, room)),
    height,
    row: reserved + count * 60 * unit,
  };
}

export function floatingTabsPositionStyle(input: {
  readonly leftInset: number;
  readonly rightInset: number;
  readonly bottomInset: number;
  readonly showsCompose: boolean;
}) {
  const left = Math.max(input.leftInset, FLOATING_TABS.edge) - FLOATING_TABS.shadow;
  const bottom = input.bottomInset + FLOATING_TABS.bottom - FLOATING_TABS.shadow;
  return input.showsCompose
    ? {
        position: "absolute" as const,
        left,
        right: 0,
        bottom,
        alignItems: "flex-start" as const,
      }
    : {
        position: "absolute" as const,
        left,
        right: Math.max(input.rightInset, FLOATING_TABS.edge) - FLOATING_TABS.shadow,
        bottom,
        alignItems: "center" as const,
      };
}

// Matches T3SidebarTabBarView.swift's trailing compose slots (64pt compact, 74pt sidebar).
const IOS_DOCK = {
  compactLeft: 8,
  compactRight: 12,
  compactComposeSlot: 64,
  sidebarComposeSlot: 74,
} as const;

export function workspaceTabDockHorizontalInsets(input: {
  readonly compact: boolean;
  readonly sidebarCompose: boolean;
  readonly showsCompose: boolean;
  readonly liquidGlass: boolean;
}): { readonly left: number; readonly right: number } {
  if (input.compact) {
    if (input.showsCompose) {
      return { left: IOS_DOCK.compactLeft, right: IOS_DOCK.compactRight };
    }
    const inset = (IOS_DOCK.compactLeft + IOS_DOCK.compactRight + IOS_DOCK.compactComposeSlot) / 2;
    return { left: inset, right: inset };
  }
  if (input.sidebarCompose && !input.showsCompose && input.liquidGlass) {
    const inset = IOS_DOCK.sidebarComposeSlot / 2;
    return { left: inset, right: inset };
  }
  return { left: 0, right: 0 };
}
