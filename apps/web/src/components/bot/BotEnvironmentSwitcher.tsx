import type {
  BotEnvironmentSwitcherStatus,
  BotEnvironmentSwitcherTone,
} from "@t3tools/client-runtime/bot";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface BotEnvironmentSwitcherItem {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind?: EnvironmentMachineKind | undefined;
  readonly status: BotEnvironmentSwitcherStatus;
}

const ALL_ENVIRONMENTS_VALUE = "__all__";
const environmentOptionValue = (environmentId: EnvironmentId) => `env:${environmentId}`;

const DOT_CLASS: Readonly<Record<Exclude<BotEnvironmentSwitcherTone, "idle">, string>> = {
  danger: "bg-destructive",
  attention: "bg-warning",
  working: "bg-info",
  offline: "bg-muted-foreground/40",
};

function formatEnvironmentStatusTooltip(
  status: BotEnvironmentSwitcherStatus,
  gt: ReturnType<typeof useGT>,
): string {
  switch (status.tone) {
    case "offline":
      return gt({ context: "bot environment switcher tooltip" })`Offline`;
    case "danger":
      return status.pendingCount > 0
        ? gt`Connected · ${{ count: status.pendingCount }} pending · Error`
        : gt`Connected · Error`;
    case "attention":
      return status.pendingCount > 0
        ? gt`Connected · ${{ count: status.pendingCount }} pending`
        : gt`Connected · Needs attention`;
    case "working":
      return gt`Connected · Running`;
    case "idle":
      return gt`Connected · Idle`;
  }
}

function formatPendingBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}

type BotEnvironmentSwitcherProps =
  | {
      readonly allowAll?: false | undefined;
      readonly items: ReadonlyArray<BotEnvironmentSwitcherItem>;
      readonly activeEnvironmentId: EnvironmentId;
      readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
    }
  | {
      readonly allowAll: true;
      readonly items: ReadonlyArray<BotEnvironmentSwitcherItem>;
      readonly activeEnvironmentId: EnvironmentId | null;
      readonly onSelectEnvironment: (environmentId: EnvironmentId | null) => void;
    };

/**
 * Compact popup menu switcher for Bot machines. Keeps the top bar single-row and stable while
 * surfacing per-machine status indicators and pending counts in the trigger and menu.
 */
export function BotEnvironmentSwitcher(props: BotEnvironmentSwitcherProps) {
  const { items } = props;
  const gt = useGT();
  const [open, setOpen] = useState(false);

  if (items.length <= 1) return null;

  const allowAll = props.allowAll === true;
  const activeItem =
    props.activeEnvironmentId !== null
      ? (items.find((item) => item.environmentId === props.activeEnvironmentId) ??
        (allowAll ? null : (items[0] ?? null)))
      : allowAll
        ? null
        : (items[0] ?? null);

  let totalPendingCount = 0;
  let anyDanger = false;
  let anyAttention = false;
  let anyWorking = false;
  let allOffline = true;
  let otherPendingCount = 0;
  let otherHasDanger = false;

  for (const item of items) {
    totalPendingCount += item.status.pendingCount;
    if (item.status.tone === "danger") anyDanger = true;
    if (item.status.tone === "attention") anyAttention = true;
    if (item.status.tone === "working") anyWorking = true;
    if (item.status.tone !== "offline") allOffline = false;
    if (activeItem !== null && item.environmentId !== activeItem.environmentId) {
      otherPendingCount += item.status.pendingCount;
      if (item.status.tone === "danger") otherHasDanger = true;
    }
  }

  const aggregatedTone: BotEnvironmentSwitcherTone = anyDanger
    ? "danger"
    : anyAttention
      ? "attention"
      : anyWorking
        ? "working"
        : allOffline
          ? "offline"
          : "idle";

  const triggerTone = activeItem !== null ? activeItem.status.tone : aggregatedTone;
  const allMachinesLabel = gt`All machines`;
  const triggerAriaLabel =
    activeItem === null
      ? gt`Switch Bot machine, ${{ label: allMachinesLabel }}`
      : otherPendingCount > 0 && otherHasDanger
        ? gt`Switch Bot machine, ${{ label: activeItem.label }}, ${{ count: otherPendingCount }} pending and error elsewhere`
        : otherPendingCount > 0
          ? gt`Switch Bot machine, ${{ label: activeItem.label }}, ${{ count: otherPendingCount }} pending elsewhere`
          : otherHasDanger
            ? gt`Switch Bot machine, ${{ label: activeItem.label }}, error elsewhere`
            : gt`Switch Bot machine, ${{ label: activeItem.label }}`;

  const triggerTooltip =
    activeItem !== null
      ? formatEnvironmentStatusTooltip(activeItem.status, gt)
      : gt`Filter by machine`;

  const selectedValue =
    activeItem !== null ? environmentOptionValue(activeItem.environmentId) : ALL_ENVIRONMENTS_VALUE;

  const handleValueChange = (nextValue: string) => {
    setOpen(false);
    if (nextValue === ALL_ENVIRONMENTS_VALUE) {
      if (props.allowAll === true && props.activeEnvironmentId !== null) {
        props.onSelectEnvironment(null);
      }
      return;
    }
    const matched = items.find((item) => environmentOptionValue(item.environmentId) === nextValue);
    if (matched === undefined || matched.environmentId === props.activeEnvironmentId) return;
    props.onSelectEnvironment(matched.environmentId);
  };

  const triggerPendingCount = activeItem !== null ? otherPendingCount : totalPendingCount;
  const triggerPendingDanger = activeItem !== null ? otherHasDanger : anyDanger;

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        side="bottom"
        disabled={open}
        label={triggerTooltip}
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="compact"
                data-testid="bot-environment-switcher"
                data-bot-machine-trigger=""
                aria-label={triggerAriaLabel}
                className="min-w-0 max-w-full shrink [-webkit-app-region:no-drag]"
              />
            }
          />
        }
      >
        {triggerTone !== "idle" ? (
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[triggerTone])}
          />
        ) : null}
        <EnvironmentMachineIcon
          aria-hidden
          kind={activeItem?.machineKind ?? "server"}
          strokeWidth={1.5}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span
          data-privacy={activeItem !== null ? "project" : undefined}
          className="min-w-0 max-w-28 truncate"
        >
          {activeItem !== null ? activeItem.label : allMachinesLabel}
        </span>
        {triggerPendingCount > 0 ? (
          <span
            aria-hidden
            className={cn(
              "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums",
              triggerPendingDanger
                ? "bg-error-surface text-destructive-foreground"
                : "bg-warning-surface text-warning-foreground",
            )}
          >
            {formatPendingBadge(triggerPendingCount)}
          </span>
        ) : activeItem !== null && otherHasDanger ? (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
        ) : null}
        <ChevronDownIcon
          aria-hidden
          strokeWidth={1.5}
          className="size-3.5 shrink-0 text-muted-foreground opacity-70"
        />
      </SharedTooltipTrigger>

      <MenuPopup align="start" side="bottom" sideOffset={4} className="min-w-52">
        <MenuRadioGroup
          aria-label={gt`Switch Bot machine`}
          value={selectedValue}
          onValueChange={handleValueChange}
        >
          {allowAll ? (
            <>
              <MenuRadioItem
                value={ALL_ENVIRONMENTS_VALUE}
                closeOnClick
                data-bot-machine-option=""
                aria-label={allMachinesLabel}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind="server"
                    strokeWidth={1.5}
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate">{allMachinesLabel}</span>
                  <span className="ms-auto flex shrink-0 items-center gap-1.5">
                    {totalPendingCount > 0 ? (
                      <span
                        aria-hidden
                        className={cn(
                          "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums",
                          anyDanger
                            ? "bg-error-surface text-destructive-foreground"
                            : "bg-warning-surface text-warning-foreground",
                        )}
                      >
                        {formatPendingBadge(totalPendingCount)}
                      </span>
                    ) : (
                      <span
                        aria-hidden
                        className="text-2xs font-medium text-muted-foreground tabular-nums"
                      >
                        {items.length}
                      </span>
                    )}
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <MenuRadioItemIndicator />
                    </span>
                  </span>
                </span>
              </MenuRadioItem>
              <MenuSeparator />
            </>
          ) : null}

          {items.map((item) => {
            const pending = item.status.pendingCount;
            const optionLabel =
              item.status.tone === "offline"
                ? gt`${{ label: item.label }}, offline`
                : pending > 0 && item.status.tone === "danger"
                  ? gt`${{ label: item.label }}, ${{ count: pending }} pending, error`
                  : pending > 0
                    ? gt`${{ label: item.label }}, ${{ count: pending }} pending`
                    : item.status.tone === "danger"
                      ? gt`${{ label: item.label }}, error`
                      : item.label;
            return (
              <MenuRadioItem
                key={item.environmentId}
                value={environmentOptionValue(item.environmentId)}
                closeOnClick
                data-bot-machine-option=""
                aria-label={optionLabel}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={item.machineKind ?? "server"}
                    strokeWidth={1.5}
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span data-privacy="project" className="min-w-0 flex-1 truncate">
                    {item.label}
                  </span>
                  <span className="ms-auto flex shrink-0 items-center gap-1.5">
                    {item.status.tone !== "idle" ? (
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          DOT_CLASS[item.status.tone],
                        )}
                      />
                    ) : null}
                    {pending > 0 ? (
                      <span
                        aria-hidden
                        className={cn(
                          "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums",
                          item.status.tone === "danger"
                            ? "bg-error-surface text-destructive-foreground"
                            : "bg-warning-surface text-warning-foreground",
                        )}
                      >
                        {formatPendingBadge(pending)}
                      </span>
                    ) : null}
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <MenuRadioItemIndicator />
                    </span>
                  </span>
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
