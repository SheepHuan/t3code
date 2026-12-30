import { describe, expect, it, vi } from "vite-plus/test";
import { appBarMenuItemsFromActions, menuActionsFromAppBarItems } from "./menuActionItems";

describe("menuActionsFromAppBarItems", () => {
  it("propagates disabled state on submenu containers and their child items", () => {
    const actions = menuActionsFromAppBarItems([
      {
        id: "auto-merge-settle",
        title: "Merge & settle when checks pass",
        icon: "folder",
        disabled: true,
        items: [
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/1",
            title: "#1 First PR",
            disabled: true,
            onPress: () => {},
          },
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/2",
            title: "#2 Second PR",
            disabled: true,
            onPress: () => {},
          },
        ],
      },
    ]);

    expect(actions).toMatchObject([
      {
        id: "auto-merge-settle",
        attributes: { disabled: true },
        subactions: [
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/1",
            attributes: { disabled: true },
          },
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/2",
            attributes: { disabled: true },
          },
        ],
      },
    ]);
  });

  it("preserves non-empty untitled inline sections, forwards submenu subtitle, and omits empty inline sections", () => {
    const actions = menuActionsFromAppBarItems([
      { id: "empty", inline: true, items: [] },
      {
        id: "scope",
        inline: true,
        items: [
          {
            id: "sort",
            title: "Sort",
            subtitle: "Updated",
            icon: "arrow.up.arrow.down",
            items: [{ id: "updated", title: "Updated", onPress: () => {} }],
          },
        ],
      },
    ]);

    expect(actions).toMatchObject([
      {
        id: "scope",
        title: "",
        displayInline: true,
        subactions: [{ id: "sort", title: "Sort", subtitle: "Updated" }],
      },
    ]);
  });
});

describe("appBarMenuItemsFromActions", () => {
  it("filters hidden items, preserves inline section metadata, and omits empty inline containers", () => {
    const onSelect = vi.fn();
    const items = appBarMenuItemsFromActions(
      [
        { id: "hidden-leaf", title: "Hidden", attributes: { hidden: true } },
        { id: "empty-inline", title: "", displayInline: true, subactions: [] },
        {
          id: "section",
          title: "",
          displayInline: true,
          subactions: [
            {
              id: "sort",
              title: "Sort",
              subtitle: "Newest",
              image: "arrow.up.arrow.down",
              subactions: [{ id: "newest", title: "Newest", state: "on" }],
            },
            {
              id: "reset",
              title: "Reset",
              attributes: { destructive: true, disabled: true },
            },
          ],
        },
      ],
      onSelect,
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "section",
      inline: true,
      items: [
        { id: "sort", title: "Sort", subtitle: "Newest", icon: "arrow.up.arrow.down" },
        { id: "reset", title: "Reset", destructive: true, disabled: true },
      ],
    });
  });
});
