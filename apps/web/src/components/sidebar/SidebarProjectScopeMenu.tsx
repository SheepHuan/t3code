import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import type { SidebarGroupBy } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { CheckIcon, FolderIcon, FolderPlusIcon, ListFilterIcon, SettingsIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { shortcutLabelForCommand } from "~/keybindings";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { usePrivacyModeEnabled } from "~/privacy/privacyMode";
import {
  buildProjectDisambiguatorMap,
  formatDisambiguatedProjectName,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectLabel } from "../ProjectLabel";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import {
  DEFAULT_SIDEBAR_SHELF_VISIBILITY,
  type SidebarShelfVisibility,
} from "./sidebarPreferences";

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function identityKey(value: string) {
  return value;
}

function resolvePopupBoundary(trigger: HTMLElement | null): {
  readonly anchor: HTMLElement | null;
  readonly width: number | null;
} {
  if (!trigger) return { anchor: null, width: null };
  const toolbar = trigger.closest<HTMLElement>("[data-sidebar-toolbar]");
  if (toolbar) {
    const toolbarWidth = Math.floor(toolbar.getBoundingClientRect().width);
    if (toolbarWidth > 0) {
      return { anchor: toolbar, width: Math.min(320, Math.max(200, toolbarWidth)) };
    }
  }
  const sidebar = trigger.closest<HTMLElement>('[data-slot="sidebar-inner"]');
  if (!sidebar) return { anchor: null, width: null };
  const sidebarRect = sidebar.getBoundingClientRect();
  if (sidebarRect.width <= 0) return { anchor: null, width: null };
  const triggerRect = trigger.getBoundingClientRect();
  const isRtl = getComputedStyle(sidebar).direction === "rtl";
  const rawInset = isRtl
    ? sidebarRect.right - triggerRect.right
    : triggerRect.left - sidebarRect.left;
  const inset = Math.max(8, Math.round(rawInset));
  return {
    anchor: null,
    width: Math.min(320, Math.max(184, Math.floor(sidebarRect.width - inset * 2))),
  };
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly canPinProjectGroup: (projectGroup: SidebarProjectSnapshot) => boolean;
  readonly onToggleProjectGroupPin: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly shelfVisibility?: SidebarShelfVisibility | undefined;
  readonly onShelfVisibilityChange?: ((next: SidebarShelfVisibility) => void) | undefined;
  readonly snoozedCount?: number | undefined;
  readonly settledCount?: number | undefined;
  readonly archivedCount?: number | undefined;
  readonly onAddProject?: (() => void) | undefined;
}

/**
 * Unified sidebar filter popover combining grouping, shelf visibility, and project scope within
 * the sidebar column boundary.
 */
export function SidebarProjectScopeMenu({
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  canPinProjectGroup,
  onToggleProjectGroupPin,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
  shelfVisibility = DEFAULT_SIDEBAR_SHELF_VISIBILITY,
  onShelfVisibilityChange,
  snoozedCount,
  settledCount,
  archivedCount,
  onAddProject,
}: SidebarProjectScopeMenuProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const groupBy = useClientSettings((settings) => settings.sidebarGroupBy);
  const privacyModeEnabled = usePrivacyModeEnabled();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const [popupBoundary, setPopupBoundary] = useState<{
    readonly anchor: HTMLElement | null;
    readonly width: number | null;
  }>({ anchor: null, width: null });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hasPopupContent = menuState.open || popupMounted;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks sidebar resizes while the filter popover is open via ResizeObserver
  useEffect(() => {
    if (!menuState.open) return;
    const container =
      triggerRef.current?.closest<HTMLElement>("[data-sidebar-toolbar]") ??
      triggerRef.current?.closest<HTMLElement>('[data-slot="sidebar-inner"]');
    if (!container) return;
    const syncBoundary = () => setPopupBoundary(resolvePopupBoundary(triggerRef.current));
    syncBoundary();
    return observeResize(container, syncBoundary);
  }, [menuState.open]);
  const baseFilter = ComboboxPrimitive.useFilter();
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  const baseKeys: readonly string[] = [
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;

  // Pinning from a row keeps rows in place while the menu is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (orderedKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0 ? orderedKeys.indexOf(projectScopeKeys[0]!) : -1;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE) {
            return false;
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
          );
        });

  const disambiguators = buildProjectDisambiguatorMap(scopeGroups);
  const labelForKey = (key: string) => {
    if (key === ALL_PROJECTS_SCOPE_VALUE) return t("All projects");
    const project = projectGroupByScopeKey.get(key);
    return project ? formatDisambiguatedProjectName(project, disambiguators) : key;
  };

  const disambiguatedScopedNames = scopedProjectGroups.map((project) =>
    formatDisambiguatedProjectName(project, disambiguators),
  );
  const scopedProjectNames = disambiguatedScopedNames.join(", ");

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    onOpenProjectSettings(projectGroup);
  };

  const handleGroupByChange = (value: SidebarGroupBy) => {
    updateClientSettings({ sidebarGroupBy: value });
  };

  const commitKeySelection = (key: string) => {
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([key]);
    }
  };

  const listExtraData = {
    projectScopeKeys,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
  };

  const hasShelfFilterOverride =
    onShelfVisibilityChange !== undefined &&
    (shelfVisibility.snoozed !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.snoozed ||
      shelfVisibility.settled !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.settled ||
      shelfVisibility.archived !== DEFAULT_SIDEBAR_SHELF_VISIBILITY.archived);
  const hasAnyFilterActive = scopedProjectGroups.length > 0 || hasShelfFilterOverride;

  const baseFilterLabel = gt`Filter threads`;
  const triggerAriaLabel =
    scopedProjectGroups.length > 0
      ? gt`Filter threads · ${{ projects: scopedProjectNames }}`
      : hasShelfFilterOverride
        ? gt`Filter threads (filtered)`
        : baseFilterLabel;

  const groupByOptions: readonly { readonly value: SidebarGroupBy; readonly label: string }[] = [
    { value: "tag", label: gt`Tag` },
    { value: "repository", label: gt`Repository` },
    { value: "none", label: gt`Flat list` },
  ];

  const sectionOptions: readonly {
    readonly key: keyof SidebarShelfVisibility;
    readonly label: string;
    readonly checked: boolean;
    readonly count: number | undefined;
  }[] = [
    {
      key: "snoozed",
      label: gt({ context: "sidebar section" })`Snoozed`,
      checked: shelfVisibility.snoozed,
      count: snoozedCount,
    },
    {
      key: "settled",
      label: gt({ context: "sidebar section" })`Settled`,
      checked: shelfVisibility.settled,
      count: settledCount,
    },
    {
      key: "archived",
      label: gt({ context: "sidebar section" })`Archived`,
      checked: shelfVisibility.archived,
      count: archivedCount,
    },
  ];

  const handleResetFilters = () => {
    onSetProjectScopeKeys([]);
    if (onShelfVisibilityChange && hasShelfFilterOverride) {
      onShelfVisibilityChange(DEFAULT_SIDEBAR_SHELF_VISIBILITY);
    }
  };

  return (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
          setPopupBoundary(resolvePopupBoundary(triggerRef.current));
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(key);
          return;
        }
        commitKeySelection(key);
      }}
    >
      <SharedTooltipTrigger
        label={triggerAriaLabel}
        side="bottom"
        render={
          <ComboboxTrigger
            render={
              <SidebarMenuButton
                ref={triggerRef}
                size="icon"
                type="button"
                aria-label={triggerAriaLabel}
                className="relative size-7 shrink-0 not-pointer-fine:overflow-visible"
              />
            }
          />
        }
      >
        <ListFilterIcon className="size-4" />
        <span
          aria-hidden
          className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
        />
        {hasAnyFilterActive ? (
          <span
            aria-hidden="true"
            data-filter-active=""
            className="pointer-events-none absolute top-1 end-1 size-1.5 rounded-full bg-sidebar-foreground"
          />
        ) : null}
      </SharedTooltipTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight="available"
        anchor={popupBoundary.anchor ?? undefined}
        align={popupBoundary.anchor ? "start" : "end"}
        collisionAvoidance={{ side: "flip", align: "shift" }}
        style={popupBoundary.width !== null ? { width: `${popupBoundary.width}px` } : undefined}
        className={cn(
          "overflow-hidden",
          popupBoundary.width === null && "w-[min(18rem,var(--available-width))]",
        )}
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <div className="flex shrink-0 flex-col gap-2.5 p-2 pb-1">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between px-1">
              <span className="text-2xs font-medium text-muted-foreground">{gt`Group by`}</span>
              {hasAnyFilterActive ? (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="cursor-pointer rounded-sm px-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {gt`Reset`}
                </button>
              ) : null}
            </div>
            <div
              role="radiogroup"
              aria-label={gt`Group by`}
              className="grid grid-cols-3 gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5 dark:bg-background/70"
            >
              {groupByOptions.map((option) => {
                const checked = groupBy === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    onClick={() => handleGroupByChange(option.value)}
                    className={cn(
                      "h-6 cursor-pointer rounded-md px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      checked
                        ? "bg-popover text-foreground shadow-2xs dark:bg-foreground/[0.14]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {onShelfVisibilityChange ? (
            <div className="flex flex-col gap-1.5">
              <span className="px-1 text-2xs font-medium text-muted-foreground">
                {gt`Sections`}
              </span>
              <div role="group" aria-label={gt`Sections`} className="grid grid-cols-3 gap-1">
                {sectionOptions.map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    role="checkbox"
                    aria-checked={option.checked}
                    onClick={() =>
                      onShelfVisibilityChange({
                        ...shelfVisibility,
                        [option.key]: !option.checked,
                      })
                    }
                    className={cn(
                      "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      option.checked
                        ? "bg-foreground/[0.09] text-foreground ring-1 ring-inset ring-foreground/20 dark:bg-foreground/[0.15] dark:ring-foreground/25"
                        : "bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground dark:bg-background/60 dark:hover:bg-foreground/[0.08]",
                    )}
                  >
                    {option.checked ? (
                      <CheckIcon className="size-3 shrink-0 opacity-80" aria-hidden="true" />
                    ) : null}
                    <span className="truncate">{option.label}</span>
                    {option.count !== undefined && option.count > 0 ? (
                      <span className="shrink-0 text-2xs tabular-nums opacity-65">
                        {option.count}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between px-1">
            <span className="text-2xs font-medium text-muted-foreground">{gt`Projects`}</span>
            {onAddProject ? (
              <button
                type="button"
                onClick={() => {
                  dispatchMenu({ type: "open-changed", open: false });
                  onAddProject();
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <FolderPlusIcon className="size-3" aria-hidden="true" />
                <span>{t("Add project")}</span>
              </button>
            ) : null}
          </div>
          <div className="rounded-lg bg-foreground/[0.045] px-1">
            <ComboboxSearchInput
              variant="toolbar"
              aria-label={t("Search projects")}
              placeholder={t("Search projects...")}
              value={menuState.query}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                ) {
                  return;
                }
                const scopeKey = combobox.getHighlightedKey();
                const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                // The thread pin shortcut pins the highlighted project here.
                if (
                  project &&
                  canPinProjectGroup(project) &&
                  isProjectPinShortcut(event, keybindings)
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  onToggleProjectGroupPin(project);
                  return;
                }
                if (event.ctrlKey || event.altKey || event.metaKey) return;
                if (event.shiftKey && event.key === "Enter") {
                  if (!project) return;
                  event.preventDefault();
                  onToggleProjectScopeKey(project.projectKey);
                  return;
                }
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
                  return;
                }
                if (project) handleProjectSettings(event, project);
              }}
              onChange={(event) => {
                dispatchMenu({
                  type: "query-changed",
                  query: event.target.value,
                });
              }}
            />
          </div>
        </div>
        <ComboboxEmpty>{t("No matching projects.")}</ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          aria-multiselectable
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const project = projectGroupByScopeKey.get(key) ?? null;
            const isSelected = project
              ? projectScopeKeySet.has(key)
              : projectScopeKeys.length === 0;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
                aria-selected={isSelected}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                onContextMenu={(event) => {
                  if (project) handleProjectSettings(event, project);
                }}
              >
                <ProjectScopeRowIcon isSelected={isSelected}>
                  {project ? (
                    <ProjectFavicon
                      project={project}
                      fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                      className="size-4 shrink-0"
                      defer
                    />
                  ) : (
                    <FolderIcon className="size-4 shrink-0" />
                  )}
                </ProjectScopeRowIcon>
                <ProjectLabel
                  name={label}
                  project={project ?? undefined}
                  className="flex-1 text-sm"
                />
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project ? (
                  <ProjectRowActions
                    pin={
                      canPinProjectGroup(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => onToggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={
                          privacyModeEnabled
                            ? undefined
                            : gt`Project settings for ${{ project: project.displayName }}`
                        }
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          handleProjectSettings(event, project);
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>
            );
          }}
        />
      </ComboboxPopup>
    </Combobox>
  );
}
