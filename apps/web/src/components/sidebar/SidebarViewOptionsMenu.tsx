import type { SidebarGroupBy } from "@t3tools/contracts/settings";
import { ListFilterIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { SidebarMenuButton } from "../ui/sidebar";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import {
  DEFAULT_SIDEBAR_SHELF_VISIBILITY,
  type SidebarShelfVisibility,
} from "./sidebarPreferences";

export interface SidebarViewOptionsMenuProps {
  readonly shelfVisibility?: SidebarShelfVisibility | undefined;
  readonly onShelfVisibilityChange?: ((next: SidebarShelfVisibility) => void) | undefined;
  readonly snoozedCount?: number | undefined;
  readonly settledCount?: number | undefined;
  readonly archivedCount?: number | undefined;
}

export function SidebarViewOptionsMenu({
  shelfVisibility = DEFAULT_SIDEBAR_SHELF_VISIBILITY,
  onShelfVisibilityChange,
  snoozedCount,
  settledCount,
  archivedCount,
}: SidebarViewOptionsMenuProps = {}) {
  const gt = useGT();
  const groupBy = useClientSettings((settings) => settings.sidebarGroupBy);

  const handleGroupByChange = (value: string) => {
    if (value === "tag" || value === "repository" || value === "none") {
      updateClientSettings({ sidebarGroupBy: value as SidebarGroupBy });
    }
  };

  const hasShelfFilterOverride =
    shelfVisibility.snoozed !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.snoozed ||
    shelfVisibility.settled !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.settled ||
    shelfVisibility.archived !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.archived;

  const triggerLabel = hasShelfFilterOverride
    ? gt`Sidebar view options (filtered)`
    : gt`Sidebar view options`;

  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarMenuButton
            size="icon"
            type="button"
            aria-label={triggerLabel}
            className="relative size-7 shrink-0"
          />
        }
      >
        <ListFilterIcon className="size-4" />
        {hasShelfFilterOverride ? (
          <span
            aria-hidden="true"
            data-filter-active=""
            className="pointer-events-none absolute top-1 end-1 size-1.5 rounded-full bg-sidebar-foreground"
          />
        ) : null}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{gt`Group by`}</MenuGroupLabel>
          <MenuRadioGroup value={groupBy} onValueChange={handleGroupByChange}>
            <MenuRadioItem value="tag">{gt`Tag`}</MenuRadioItem>
            <MenuRadioItem value="repository">{gt`Repository`}</MenuRadioItem>
            <MenuRadioItem value="none">{gt`Flat list`}</MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        {onShelfVisibilityChange ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>{gt`Sections`}</MenuGroupLabel>
              <MenuCheckboxItem
                indicatorPlacement="end"
                checked={shelfVisibility.snoozed}
                onCheckedChange={(checked) =>
                  onShelfVisibilityChange({ ...shelfVisibility, snoozed: Boolean(checked) })
                }
              >
                <span className="flex flex-1 items-center justify-between gap-3">
                  <span>{gt({ context: "sidebar section" })`Snoozed`}</span>
                  {snoozedCount !== undefined && snoozedCount > 0 ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {snoozedCount}
                    </span>
                  ) : null}
                </span>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                indicatorPlacement="end"
                checked={shelfVisibility.settled}
                onCheckedChange={(checked) =>
                  onShelfVisibilityChange({ ...shelfVisibility, settled: Boolean(checked) })
                }
              >
                <span className="flex flex-1 items-center justify-between gap-3">
                  <span>{gt({ context: "sidebar section" })`Settled`}</span>
                  {settledCount !== undefined && settledCount > 0 ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {settledCount}
                    </span>
                  ) : null}
                </span>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                indicatorPlacement="end"
                checked={shelfVisibility.archived}
                onCheckedChange={(checked) =>
                  onShelfVisibilityChange({ ...shelfVisibility, archived: Boolean(checked) })
                }
              >
                <span className="flex flex-1 items-center justify-between gap-3">
                  <span>{gt({ context: "sidebar section" })`Archived`}</span>
                  {archivedCount !== undefined && archivedCount > 0 ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {archivedCount}
                    </span>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
