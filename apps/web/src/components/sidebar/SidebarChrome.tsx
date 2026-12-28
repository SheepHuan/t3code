import { useUiTranslation } from "../../hooks/useUiTranslation";
import { isMeituanServiceEnabled, type EnvironmentId } from "@t3tools/contracts";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import {
  BookOpenIcon,
  ChartNoAxesColumnIcon,
  ClipboardListIcon,
  SettingsIcon,
  ChevronDownIcon,
  EyeOffIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import type { ComponentProps, ReactNode } from "react";
import { lazy, memo, Suspense, useRef } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { APP_BASE_NAME } from "../../branding";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { cn } from "../../lib/utils";
import { setPrivacyModeEnabled, usePrivacyModeEnabled } from "../../privacy/privacyMode";
import {
  useConnectedEnvironmentIds,
  usePrimaryEnvironmentId,
  usePullRequestsSupported,
} from "../../state/environments";
import { useRequirementsRouteTarget } from "../../lib/requirementsRoute";
import { prefetchRequirementIssues } from "@t3tools/client-runtime/state/requirement-board";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { MergedSkillsRegistry } from "@t3tools/client-runtime/state/skills";
import { issueEnvironment } from "../../state/issues";
import { hasSkillAttentionAtom } from "../../state/skills";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { shortcutLabelForCommand } from "../../keybindings";
import { useMacosWindowControlsVisible } from "../../lib/windowControlsOverlay";
import { SidebarShortcut, type SidebarShortcutIndicator } from "./SidebarShortcut";
import { useNavigateToMainApp } from "./mainAppLocation";
import { useSidebarPreferences } from "./sidebarPreferences";
import { NavigationHistoryControls } from "../NavigationHistoryControls";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const T3ConnectMainSidebarNotice = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectMainSidebarNotice,
  })),
);

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const gt = useGT();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const showMacosWindowControls = useMacosWindowControlsVisible();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const usagePageOpen = useLocation({ select: (location) => location.pathname === "/usage" });
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;
  const shortcutLabel = shortcutLabelForCommand(keybindings, "sidebar.toggle", {
    context: { usagePageOpen },
  });
  const toggleTooltip = shortcutLabel
    ? gt`Toggle main sidebar (${{ shortcut: shortcutLabel }})`
    : gt`Toggle main sidebar`;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-2 [[data-slot=sidebar-wrapper]:not([data-sidebar-drag-state=expanded])_[data-collapsible=icon]_&]:justify-center [[data-slot=sidebar-wrapper]:not([data-sidebar-drag-state=expanded])_[data-collapsible=icon]_&]:px-0 [[data-sidebar-drag-state=collapsed]_&]:justify-center [[data-sidebar-drag-state=collapsed]_&]:px-0",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div
        className={cn(
          "relative z-10 flex min-w-0 flex-1 items-center gap-2 [[data-slot=sidebar-wrapper]:not([data-sidebar-drag-state=expanded])_[data-collapsible=icon]_&]:hidden [[data-sidebar-drag-state=collapsed]_&]:hidden",
          showMacosWindowControls ? "pl-(--workspace-controls-left)" : "pl-3",
        )}
      >
        <span className="truncate text-sm font-medium tracking-tight text-sidebar-foreground select-none">
          {APP_BASE_NAME}
        </span>
        {pillLabel ? (
          <div className="flex h-7 shrink-0 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      <div
        className={cn(
          "relative z-10 flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]",
          showMacosWindowControls &&
            "[[data-slot=sidebar-wrapper]:not([data-sidebar-drag-state=expanded])_[data-collapsible=icon]_&]:hidden [[data-sidebar-drag-state=collapsed]_&]:hidden",
        )}
      >
        <NavigationHistoryControls onBackdrop={backdropVariant !== null} />
        <SharedTooltipTrigger
          label={toggleTooltip}
          side="bottom"
          render={
            <SidebarTrigger
              variant={backdropVariant ? "media-navigation" : "ghost"}
              className="relative top-auto translate-y-0"
              aria-label={gt`Toggle main sidebar`}
            />
          }
        />
      </div>
    </div>
  );
});

export function SidebarScopeTrigger({
  icon,
  trailing,
  children,
  className,
  ...props
}: ComponentProps<typeof Button> & {
  icon: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <Button
      {...props}
      variant="ghost"
      size="sm"
      className={cn("min-w-0 max-w-full justify-start", className)}
    >
      {icon}
      <span className="min-w-0 truncate">{children}</span>
      {trailing}
      <ChevronDownIcon className="text-muted-foreground" />
    </Button>
  );
}

export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const showMacosWindowControls = useMacosWindowControlsVisible();
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      inert
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max items-center gap-2 border-r border-transparent pr-2"
      ref={observeWidth}
    >
      <div
        className={cn(
          "flex items-center gap-2",
          showMacosWindowControls ? "pl-(--workspace-controls-left)" : "pl-3",
        )}
      >
        <span className="text-sm font-medium tracking-tight">{APP_BASE_NAME}</span>
        {pillLabel ? (
          <div className="flex h-7 shrink-0 items-center">
            <Badge size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-1">
        <NavigationHistoryControls />
        <span className="size-[var(--workspace-titlebar-control-size)] shrink-0" />
      </div>
    </div>
  );
}

type SidebarRailRouteId = "pullRequests" | "requirements" | "usage" | "skills";

interface SidebarRailRouteItem {
  readonly id: SidebarRailRouteId;
  readonly icon: ReactNode;
  readonly label: string;
  readonly current: boolean;
  readonly indicator?: SidebarShortcutIndicator | undefined;
  readonly onClick: () => void;
  readonly onIntent?: (() => void) | undefined;
}

const NO_SKILL_ATTENTION_ATOM = Atom.make(false);

export const SidebarNavigationRail = memo(function SidebarNavigationRail({
  hasPendingAttention = false,
  onCyclePendingAttention,
  isElectron = false,
  preferredEnvironmentId,
  visibleEnvironmentIds,
  mergedSkillsRegistry,
}: {
  hasPendingAttention?: boolean;
  onCyclePendingAttention?: (() => boolean) | undefined;
  isElectron?: boolean;
  preferredEnvironmentId?: EnvironmentId | null | undefined;
  visibleEnvironmentIds?: readonly EnvironmentId[] | null | undefined;
  mergedSkillsRegistry?: MergedSkillsRegistry | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const privacyModeEnabled = usePrivacyModeEnabled();
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const [preferences, setPreferences] = useSidebarPreferences();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], end: ["Space"], cancel: ["Escape"] },
    }),
  );
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, open, setOpen, setOpenMobile } = useSidebar();
  const { pathname, searchStr } = useLocation({
    select: (location) => ({ pathname: location.pathname, searchStr: location.searchStr }),
  });
  const isLedgerRoute =
    pathname === "/bot" && new URLSearchParams(searchStr).get("view") === "ledger";
  const isSettingsRoute = pathname.startsWith("/settings");
  const isSkillsRoute = pathname === "/skills" || pathname.startsWith("/skills/");
  const isPullRequestsRoute = pathname === "/pull-requests";
  const isRequirementsRoute =
    pathname === "/requirements" || pathname === "/issues" || isLedgerRoute;
  const isUsageRoute = pathname === "/usage";
  const isThreadsRoute =
    !isSettingsRoute &&
    !isSkillsRoute &&
    !isPullRequestsRoute &&
    !isRequirementsRoute &&
    !isUsageRoute;
  const resolveRequirementsTarget = useRequirementsRouteTarget();
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const liveHasSkillAttention = useAtomValue(
    mergedSkillsRegistry === undefined ? hasSkillAttentionAtom : NO_SKILL_ATTENTION_ATOM,
  );
  const hasSkillAttention =
    mergedSkillsRegistry !== undefined
      ? mergedSkillsRegistry.conflictCount > 0 || mergedSkillsRegistry.failedCount > 0
      : liveHasSkillAttention;
  const pullRequestsSupported = usePullRequestsSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const environmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const visibleConnectedEnvironmentIds =
    visibleEnvironmentIds != null
      ? environmentIds.filter((id) => visibleEnvironmentIds.includes(id))
      : environmentIds;
  const effectivePreferredEnvironmentId =
    preferredEnvironmentId ?? preferences.environmentId ?? primaryEnvironmentId;
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleThreadsClick = () => {
    if (!isThreadsRoute) {
      closeMobileSidebar();
      if (!isMobile && !open) setOpen(true);
      void navigateToMainApp();
      return;
    }
    if (!isMobile && !open) {
      if (onCyclePendingAttention?.()) return;
      setOpen(true);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };
  const handleSkillsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/skills" });
  };
  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };

  const skillsShortcutIndicator: SidebarShortcutIndicator | undefined = hasSkillAttention
    ? "warning"
    : undefined;
  const routeItems: SidebarRailRouteItem[] = [];
  if (pullRequestsSupported && !hiddenEntries.includes("pullRequests")) {
    routeItems.push({
      id: "pullRequests",
      icon: <PullRequestGlyph.pullRequest />,
      label: t("Pull requests"),
      current: isPullRequestsRoute,
      onClick: handlePullRequestsClick,
    });
  }
  if (!hiddenEntries.includes("issues")) {
    routeItems.push({
      id: "requirements",
      icon: <ClipboardListIcon />,
      label: gt`Requirements & deliveries`,
      current: isRequirementsRoute,
      onClick: () => {
        closeMobileSidebar();
        const destination = resolveRequirementsTarget(
          {},
          effectivePreferredEnvironmentId,
          visibleEnvironmentIds,
        );
        void navigate(destination);
      },
      onIntent: () => {
        const prefetchEnvironmentIds =
          visibleConnectedEnvironmentIds.length > 0
            ? visibleConnectedEnvironmentIds
            : environmentIds;
        void prefetchRequirementIssues(
          appAtomRegistry,
          sourceControlEnvironment.issues,
          prefetchEnvironmentIds,
          undefined,
          (id) =>
            isMeituanServiceEnabled(
              appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
              "requirements",
            ),
          (id) =>
            appAtomRegistry.get(serverEnvironment.configValueAtom(id))?.requirementIssueTrackers
              ? issueEnvironment.list
              : undefined,
        );
      },
    });
  }
  if (!hiddenEntries.includes("usage")) {
    routeItems.push({
      id: "usage",
      icon: <ChartNoAxesColumnIcon />,
      label: t("Usage"),
      current: isUsageRoute,
      onClick: handleUsageClick,
    });
  }
  routeItems.push({
    id: "skills",
    icon: <BookOpenIcon />,
    label: gt`Skills`,
    current: isSkillsRoute,
    indicator: skillsShortcutIndicator,
    onClick: handleSkillsClick,
  });

  const orderedRouteItems = [
    ...preferences.shortcuts.flatMap((id) => routeItems.find((item) => item.id === id) ?? []),
    ...routeItems.filter((item) => !preferences.shortcuts.includes(item.id)),
  ];
  const shortcutLabel = (id: string | number) =>
    routeItems.find((item) => item.id === id)?.label ?? "";

  return (
    <div
      data-sidebar-rail=""
      className="flex w-(--sidebar-width-icon) shrink-0 flex-col items-center gap-1.5 pt-(--sidebar-content-inset) pb-2"
    >
      <div className="flex flex-col items-center gap-1.5 [-webkit-app-region:no-drag]">
        <div className="relative" data-shortcut="threads">
          <SharedTooltipTrigger
            label={gt`Threads`}
            side="right"
            render={
              <SidebarMenuButton
                aria-label={gt`Threads`}
                aria-current={isThreadsRoute ? "page" : undefined}
                isActive={isThreadsRoute}
                onClick={handleThreadsClick}
                size="icon"
                variant="rail"
              />
            }
          >
            <MessageSquareIcon />
          </SharedTooltipTrigger>
          {hasPendingAttention ? (
            <span
              aria-hidden="true"
              data-shortcut-indicator="warning"
              className={cn(
                "pointer-events-none absolute top-1 end-1 size-2 rounded-full bg-warning ring-2",
                isThreadsRoute ? "ring-sidebar-row-selected" : "ring-sidebar",
              )}
            />
          ) : null}
        </div>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          accessibility={{
            screenReaderInstructions: {
              draggable: t(
                "Press Space to reorder, arrow keys to move, Space to save, or Escape to cancel. Press Enter to open.",
              ),
            },
            announcements: {
              onDragStart: ({ active }) =>
                t("Reordering {shortcut}", { shortcut: shortcutLabel(active.id) }),
              onDragOver: ({ active, over }) =>
                over
                  ? t("Move {shortcut} to position {position}", {
                      shortcut: shortcutLabel(active.id),
                      position: orderedRouteItems.findIndex((item) => item.id === over.id) + 1,
                    })
                  : undefined,
              onDragEnd: () => t("Shortcut order saved"),
              onDragCancel: () => t("Reordering cancelled"),
            },
          }}
          onDragEnd={({ active, over }) => {
            if (!over || active.id === over.id) return;
            setPreferences((current) => {
              const currentRailIds = current.shortcuts.filter((id): id is SidebarRailRouteId =>
                routeItems.some((item) => item.id === id),
              );
              const orderedIds = [
                ...currentRailIds,
                ...routeItems.map((item) => item.id).filter((id) => !currentRailIds.includes(id)),
              ];
              const from = orderedIds.findIndex((id) => id === active.id);
              const to = orderedIds.findIndex((id) => id === over.id);
              return from < 0 || to < 0
                ? current
                : {
                    ...current,
                    shortcuts: arrayMove(orderedIds, from, to),
                  };
            });
          }}
        >
          <SortableContext
            items={orderedRouteItems.map((item) => item.id)}
            strategy={verticalListSortingStrategy}
          >
            <SidebarMenu aria-label={t("Sidebar shortcuts")} className="w-auto items-center">
              {orderedRouteItems.map((item) => (
                <SidebarShortcut
                  key={item.id}
                  id={item.id}
                  label={item.label}
                  current={item.current}
                  indicator={item.indicator}
                  onClick={item.onClick}
                  onIntent={item.onIntent}
                  tooltipSide="right"
                  variant="rail"
                >
                  {item.icon}
                </SidebarShortcut>
              ))}
            </SidebarMenu>
          </SortableContext>
        </DndContext>
      </div>
      <div className={cn("w-full flex-1", isElectron && "drag-region")} />
      <div className="flex flex-col items-center gap-1.5 [-webkit-app-region:no-drag]">
        <SidebarMenu className="w-auto items-center">
          <SidebarHostPressureWarning placement="rail" />
          <SidebarUpdatePill placement="rail" />
          {privacyModeEnabled ? (
            <SidebarMenuItem className="shrink-0">
              <SharedTooltipTrigger
                label={t("Turn off privacy mode")}
                side="right"
                render={
                  <SidebarMenuButton
                    aria-label={t("Turn off privacy mode")}
                    aria-pressed
                    isActive
                    onClick={() => {
                      setPrivacyModeEnabled(false);
                      // The icon unmounts with the mode; avoid dropping keyboard focus to the body.
                      settingsButtonRef.current?.focus();
                    }}
                    size="icon"
                    variant="rail"
                  />
                }
              >
                <EyeOffIcon />
              </SharedTooltipTrigger>
            </SidebarMenuItem>
          ) : null}
          <SidebarMenuItem data-shortcut="settings" className="shrink-0">
            <div className="relative">
              <SharedTooltipTrigger
                label={t("Settings")}
                side="right"
                render={
                  <SidebarMenuButton
                    ref={settingsButtonRef}
                    aria-label={t("Settings")}
                    aria-current={isSettingsRoute ? "page" : undefined}
                    isActive={isSettingsRoute}
                    onClick={handleSettingsClick}
                    size="icon"
                    variant="rail"
                  />
                }
              >
                <SettingsIcon />
              </SharedTooltipTrigger>
              {hasMcpFailures ? (
                <span
                  aria-hidden="true"
                  data-shortcut-indicator="warning"
                  className={cn(
                    "pointer-events-none absolute top-1 end-1 size-2 rounded-full bg-warning ring-2",
                    isSettingsRoute ? "ring-sidebar-row-selected" : "ring-sidebar",
                  )}
                />
              ) : null}
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
    </div>
  );
});

export const SidebarChromeNotices = memo(function SidebarChromeNotices() {
  return (
    <div
      data-sidebar="footer"
      className="@container flex flex-col gap-2 px-(--sidebar-content-inset) pb-(--sidebar-content-inset) empty:hidden"
    >
      {hasCloudPublicConfig() ? (
        <Suspense fallback={null}>
          <T3ConnectMainSidebarNotice />
        </Suspense>
      ) : null}
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarThreadUndoNotice inSidebar />
    </div>
  );
});
