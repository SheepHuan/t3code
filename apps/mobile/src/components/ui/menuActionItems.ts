import type { MenuAction } from "@react-native-menu/menu";
import type { AppBarMenuItem } from "./AppBar.types";

export type PopupMenuAction = MenuAction & {
  readonly compactSection?: boolean;
  readonly subactions?: PopupMenuAction[];
};

/** Adapts a `MenuAction` tree and its selection handler to `AppBar` menu items. */
export function appBarMenuItemsFromActions(
  actions: ReadonlyArray<MenuAction>,
  onSelect: (id: string) => void,
): AppBarMenuItem[] {
  return actions.flatMap((action, index): AppBarMenuItem[] => {
    if (action.attributes?.hidden) return [];
    const id = action.id ?? String(index);
    if (action.subactions !== undefined) {
      const items = appBarMenuItemsFromActions(action.subactions, onSelect);
      if (action.displayInline && items.length === 0) return [];
      return [
        {
          id,
          title: action.title || undefined,
          subtitle: action.subtitle,
          icon: action.image,
          inline: action.displayInline,
          disabled: action.attributes?.disabled,
          items,
        },
      ];
    }
    return [
      {
        id,
        title: action.title,
        subtitle: action.subtitle,
        icon: action.image,
        iconColor: action.imageColor,
        selected: action.state === "on",
        disabled: action.attributes?.disabled,
        destructive: action.attributes?.destructive,
        onPress: () => onSelect(id),
      },
    ];
  });
}

/** Adapts `AppBar` menu items to a `Menu`'s actions; `findAppBarMenuItem` resolves a selection. */
export function menuActionsFromAppBarItems(
  items: ReadonlyArray<AppBarMenuItem>,
): PopupMenuAction[] {
  return items.flatMap((item): PopupMenuAction[] => {
    if ("items" in item) {
      const subactions = menuActionsFromAppBarItems(item.items);
      if (item.inline && subactions.length === 0) return [];
      return [
        {
          id: item.id,
          title: item.title ?? "",
          subtitle: item.subtitle,
          image: item.icon,
          displayInline: item.inline,
          ...(item.disabled ? { attributes: { disabled: true } } : {}),
          ...(item.compactSection ? { compactSection: true } : {}),
          subactions,
        },
      ];
    }
    return [
      {
        id: item.id,
        title: item.title,
        subtitle: item.subtitle,
        image: item.icon,
        imageColor: item.iconColor,
        state: item.selected ? "on" : undefined,
        attributes:
          item.disabled || item.destructive
            ? { disabled: item.disabled, destructive: item.destructive }
            : undefined,
      },
    ];
  });
}

export function findAppBarMenuItem(
  items: ReadonlyArray<AppBarMenuItem>,
  id: string,
): Extract<AppBarMenuItem, { readonly onPress: () => void }> | undefined {
  for (const item of items) {
    if ("items" in item) {
      const action = findAppBarMenuItem(item.items, id);
      if (action) return action;
    } else if (item.id === id) {
      return item;
    }
  }
  return undefined;
}
