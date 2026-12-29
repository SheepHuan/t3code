import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { ServerIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export function useEnvironmentFilterLabel(
  environments: readonly { readonly environmentId: EnvironmentId; readonly label: string }[],
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
) {
  const gt = useGT();
  const selected = environments.filter(
    (environment) => !excludedEnvironmentIds.has(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const label = !filtered
    ? gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;
  return { selected, filtered, label };
}

export function SidebarEnvironmentRailSwitcher(props: {
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onChange: (excludedIds: ReadonlySet<EnvironmentId>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const statusDescriptionId = useId();
  const listId = useId();
  const {
    selected,
    filtered,
    label: environmentLabel,
  } = useEnvironmentFilterLabel(props.environments, props.excludedEnvironmentIds);
  const totalCount = props.environments.length;

  // Auto-hide when only one environment is configured and no stale filter is active.
  if (totalCount <= 1 && !filtered) {
    return null;
  }

  const selectedCount = selected.length;
  const allSelected = selectedCount === totalCount;
  const onlineCount = props.environments.filter((environment) =>
    props.connectedEnvironmentIds.has(environment.environmentId),
  ).length;
  const onlineSelectedCount = selected.filter((environment) =>
    props.connectedEnvironmentIds.has(environment.environmentId),
  ).length;
  const onlineState =
    selectedCount === 0 || onlineSelectedCount === 0
      ? "offline"
      : onlineSelectedCount === selectedCount
        ? "online"
        : "partial";
  const showEnvironmentStatusDot = totalCount > 0 && onlineState !== "online";
  const statusTooltip =
    selectedCount === 0
      ? gt`No environments selected`
      : onlineState === "offline"
        ? gt`Offline`
        : onlineState === "partial"
          ? gt`${{ online: onlineSelectedCount }}/${{ total: selectedCount }} online`
          : filtered
            ? gt`${{ selected: selectedCount }}/${{ total: totalCount }} environments · all online`
            : null;
  const showStatusIndicator = totalCount > 0 && statusTooltip !== null;
  const triggerAriaLabel = filtered
    ? gt`Environments · ${{ environments: environmentLabel }}`
    : gt`Environments`;
  const onlineSummaryDotClass =
    onlineCount === totalCount ? "bg-success" : onlineCount > 0 ? "bg-warning" : "bg-destructive";
  const onlineSummaryTextClass =
    onlineCount === totalCount
      ? "text-muted-foreground"
      : onlineCount > 0
        ? "text-warning-foreground"
        : "text-destructive-foreground";

  const soloEnvironment = (targetId: EnvironmentId) => {
    const next = new Set(
      props.environments
        .filter((environment) => environment.environmentId !== targetId)
        .map((environment) => environment.environmentId),
    );
    props.onChange(next);
  };

  return (
    <SidebarMenuItem data-shortcut="environments" className="shrink-0">
      {showStatusIndicator ? (
        <span id={statusDescriptionId} className="sr-only">
          {statusTooltip}
        </span>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <div className="relative">
          <SharedTooltipTrigger
            label={triggerAriaLabel}
            side="right"
            render={
              <PopoverTrigger
                render={
                  <SidebarMenuButton
                    size="icon"
                    variant="rail"
                    type="button"
                    isActive={filtered || open}
                    aria-label={triggerAriaLabel}
                    aria-describedby={showStatusIndicator ? statusDescriptionId : undefined}
                  />
                }
              />
            }
          >
            <ServerIcon />
          </SharedTooltipTrigger>
          {showEnvironmentStatusDot ? (
            <span
              aria-hidden="true"
              data-environment-status={onlineState}
              className={cn(
                "pointer-events-none absolute top-1 end-1 size-2 rounded-full ring-2",
                onlineState === "partial" ? "bg-warning" : "bg-destructive",
                filtered || open ? "ring-sidebar-row-selected" : "ring-sidebar",
              )}
            />
          ) : filtered ? (
            <span
              aria-hidden="true"
              data-filter-active=""
              className={cn(
                "pointer-events-none absolute top-1 end-1 size-2 rounded-full bg-sidebar-foreground ring-2",
                filtered || open ? "ring-sidebar-row-selected" : "ring-sidebar",
              )}
            />
          ) : null}
        </div>
        <PopoverPopup
          side="right"
          align="end"
          sideOffset={8}
          padding="none"
          radius="xl"
          className="w-62 overflow-hidden"
          finalFocus={(closeType) => closeType === "keyboard"}
        >
          <div className="flex flex-col gap-1 p-1.5">
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-xs font-medium text-foreground">{gt`Environments`}</span>
              {totalCount > 0 ? (
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium tabular-nums",
                    onlineSummaryTextClass,
                  )}
                >
                  <span
                    aria-hidden
                    className={cn("size-1.5 rounded-full", onlineSummaryDotClass)}
                  />
                  <span>{gt`${{ online: onlineCount }}/${{ total: totalCount }} online`}</span>
                </span>
              ) : null}
            </div>
            <div
              id={listId}
              role="group"
              aria-label={gt`Filter environments`}
              className="flex max-h-[min(16rem,calc(var(--available-height)-6rem))] flex-col gap-0.5 overflow-y-auto"
            >
              <label className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-base transition-colors hover:bg-accent sm:min-h-7 sm:text-sm">
                <Checkbox
                  aria-label={gt`All environments`}
                  checked={allSelected}
                  indeterminate={!allSelected && selectedCount > 0}
                  onCheckedChange={(checked) =>
                    props.onChange(
                      checked
                        ? new Set()
                        : new Set(
                            props.environments.map((environment) => environment.environmentId),
                          ),
                    )
                  }
                />
                <span className="min-w-0 flex-1 truncate">{gt`All environments`}</span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums"
                >
                  {totalCount}
                </span>
              </label>
              {props.environments.map((environment, index) => {
                const connected = props.connectedEnvironmentIds.has(environment.environmentId);
                const checked = !props.excludedEnvironmentIds.has(environment.environmentId);
                const isOnlySelected = checked && selectedCount === 1;
                const canSolo = totalCount > 1 && !isOnlySelected;
                const statusId = `${listId}-env-${index}-status`;
                return (
                  <div
                    key={environment.environmentId}
                    data-environment-connected={connected ? "true" : "false"}
                    className="group/env-row flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1 text-base transition-colors hover:bg-accent sm:min-h-7 sm:text-sm"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                      <Checkbox
                        aria-label={environment.label}
                        aria-describedby={statusId}
                        checked={checked}
                        onCheckedChange={(nextChecked) => {
                          const liveIds = new Set(
                            props.environments.map((item) => item.environmentId),
                          );
                          const next = new Set(
                            [...props.excludedEnvironmentIds].filter((id) => liveIds.has(id)),
                          );
                          if (nextChecked) next.delete(environment.environmentId);
                          else next.add(environment.environmentId);
                          props.onChange(next);
                        }}
                      />
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={
                          props.machineByEnvironmentId.get(environment.environmentId) ?? "server"
                        }
                        className={cn(
                          "size-3.5 shrink-0 text-muted-foreground",
                          !connected && "opacity-60",
                        )}
                      />
                      <span
                        data-privacy="project"
                        className={cn(
                          "min-w-0 flex-1 truncate",
                          !connected && "text-muted-foreground",
                        )}
                      >
                        {environment.label}
                      </span>
                    </label>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <div className="pointer-fine:grid pointer-fine:items-center pointer-fine:justify-items-end pointer-coarse:inline-flex pointer-coarse:items-center pointer-coarse:gap-1.5">
                        <span
                          id={statusId}
                          className={cn(
                            "pointer-fine:col-start-1 pointer-fine:row-start-1 pointer-events-none inline-flex shrink-0 items-center gap-1 transition-opacity",
                            canSolo &&
                              "pointer-fine:group-hover/env-row:opacity-0 pointer-fine:group-focus-within/env-row:opacity-0",
                          )}
                        >
                          {environment.environmentId === props.primaryEnvironmentId ? (
                            <span className="text-2xs text-muted-foreground">{gt`This machine`}</span>
                          ) : null}
                          {connected ? (
                            <span className="sr-only">{gt`Connected`}</span>
                          ) : (
                            <span className="text-2xs text-destructive-foreground">{gt`Offline`}</span>
                          )}
                        </span>
                        {canSolo ? (
                          <button
                            type="button"
                            aria-label={gt`Only ${{ environment: environment.label }}`}
                            onClick={() => soloEnvironment(environment.environmentId)}
                            className="pointer-fine:col-start-1 pointer-fine:row-start-1 pointer-events-none cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium text-muted-foreground opacity-0 transition-opacity outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/env-row:pointer-events-auto group-hover/env-row:opacity-100 group-focus-within/env-row:pointer-events-auto group-focus-within/env-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
                          >
                            {gt`Only`}
                          </button>
                        ) : null}
                      </div>
                      <ConnectionStatusDot
                        dotClassName={connected ? "bg-success" : "bg-destructive"}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
