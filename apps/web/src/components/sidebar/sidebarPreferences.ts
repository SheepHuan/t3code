import { EnvironmentId, ForwardCompatibleArray } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

export const SIDEBAR_PREFERENCES_KEY = "t3code:sidebar:preferences";
const SidebarPreferences = Schema.Struct({
  shortcuts: ForwardCompatibleArray(
    Schema.Literals([
      "settings",
      "skills",
      "bot",
      "pullRequests",
      "requirements",
      "workflows",
      "usage",
      "archived",
    ]),
  ),
  environmentId: Schema.optionalKey(EnvironmentId),
});
const DEFAULT_PREFERENCES: typeof SidebarPreferences.Type = {
  shortcuts: ["pullRequests", "requirements", "skills", "workflows"],
};

export const SIDEBAR_SHELF_VISIBILITY_KEY = "t3code:sidebar:shelf-visibility";
const SidebarShelfVisibilitySchema = Schema.Struct({
  snoozed: Schema.Boolean,
  settled: Schema.Boolean,
  archived: Schema.Boolean,
});
export type SidebarShelfVisibility = typeof SidebarShelfVisibilitySchema.Type;
export const DEFAULT_SIDEBAR_SHELF_VISIBILITY: SidebarShelfVisibility = {
  snoozed: true,
  settled: false,
  archived: false,
};

const DEFAULT_SIDEBAR_SHORTCUT_SLOT_PX = 32;
const DEFAULT_SIDEBAR_SHORTCUT_GAP_PX = 4;

/** How many shortcuts fit on one row; overflows into an ellipsis menu only when width runs out. */
export function computeVisibleSidebarShortcutCount(input: {
  readonly totalCount: number;
  readonly availableWidth: number;
  readonly slotWidth?: number;
  readonly gap?: number;
}): number {
  const {
    totalCount,
    availableWidth,
    slotWidth = DEFAULT_SIDEBAR_SHORTCUT_SLOT_PX,
    gap = DEFAULT_SIDEBAR_SHORTCUT_GAP_PX,
  } = input;
  if (totalCount <= 0) return 0;
  if (slotWidth <= 0) return totalCount;
  if (availableWidth <= 0) return 0;
  const widthFor = (count: number) => (count <= 0 ? 0 : count * slotWidth + (count - 1) * gap);
  if (widthFor(totalCount) <= availableWidth) return totalCount;
  const budgetForVisible = availableWidth - slotWidth - gap;
  if (budgetForVisible < slotWidth) return 0;
  return Math.min(totalCount - 1, Math.floor((budgetForVisible + gap) / (slotWidth + gap)));
}

export function useSidebarPreferences() {
  return useLocalStorage(SIDEBAR_PREFERENCES_KEY, DEFAULT_PREFERENCES, SidebarPreferences);
}

export function useSidebarShelfVisibility() {
  return useLocalStorage(
    SIDEBAR_SHELF_VISIBILITY_KEY,
    DEFAULT_SIDEBAR_SHELF_VISIBILITY,
    SidebarShelfVisibilitySchema,
  );
}

export function readSidebarPreferences() {
  return readLocalStorageValue(SIDEBAR_PREFERENCES_KEY, DEFAULT_PREFERENCES, SidebarPreferences);
}

export function resolveSidebarEnvironmentId(
  selectedId: EnvironmentId | undefined,
  environments: readonly { environmentId: EnvironmentId }[],
): EnvironmentId | null {
  return selectedId !== undefined &&
    environments.some(({ environmentId }) => environmentId === selectedId)
    ? selectedId
    : null;
}

export function resolveActiveExcludedEnvironmentIds(
  excludedIds: readonly EnvironmentId[],
  liveEnvironmentIds: Iterable<EnvironmentId>,
): Set<EnvironmentId> {
  if (excludedIds.length === 0) return new Set();
  const liveIds = new Set(liveEnvironmentIds);
  return new Set(excludedIds.filter((id) => liveIds.has(id)));
}
