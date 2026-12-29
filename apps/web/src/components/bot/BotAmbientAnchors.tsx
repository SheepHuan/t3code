import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_BOT_NAME, type EnvironmentId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
} from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toggleBotAmbientSheet, useBotAmbientState } from "./botAmbientStore";
import { BotPetIcon } from "./BotPetIcon";
import type { BotPetVisualState } from "./botPetState";
import {
  useActiveBotEntryPlacement,
  useAllEnvironmentsBotData,
  type AllEnvironmentsBotData,
} from "./useAllEnvironmentsBotData";

const BOT_PET_HOP_DURATION_MS = 160;

export interface BotAnchorMicroBubbleCopy {
  readonly text: string;
  readonly sensitive: boolean;
  readonly tone: "danger" | "warning" | "success";
}

export function useBotPetHop() {
  const [hopping, setHopping] = useState(false);
  const [hopNonce, setHopNonce] = useState(0);
  const timerRef = useRef<number | null>(null);
  const ownerWindowRef = useRef<Window | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending one-shot micro-hop timer on unmount
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        (ownerWindowRef.current ?? window).clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  const triggerHop = (event?: MouseEvent<HTMLElement>) => {
    const ownerWindow = event?.currentTarget.ownerDocument.defaultView ?? window;
    ownerWindowRef.current = ownerWindow;
    if (timerRef.current !== null) {
      ownerWindow.clearTimeout(timerRef.current);
    }
    setHopNonce((count) => count + 1);
    setHopping(true);
    timerRef.current = ownerWindow.setTimeout(() => {
      timerRef.current = null;
      setHopping(false);
    }, BOT_PET_HOP_DURATION_MS);
  };

  return { hopping, hopNonce, triggerHop };
}

export function resolveBotAnchorMicroBubble(
  data: AllEnvironmentsBotData,
  gt: ReturnType<typeof useGT>,
): BotAnchorMicroBubbleCopy | null {
  const { visualState, aggregated } = data;
  if (visualState !== "attention" && visualState !== "stuck" && visualState !== "celebrate") {
    return null;
  }
  const topTitle = aggregated.needsYou[0]?.item.targetTitle.trim() ?? "";
  if (visualState === "celebrate") {
    return { text: gt`All caught up`, sensitive: false, tone: "success" };
  }
  if (topTitle.length > 0) {
    return {
      text: topTitle,
      sensitive: true,
      tone: visualState === "stuck" ? "danger" : "warning",
    };
  }
  if (visualState === "stuck") {
    return { text: gt`Recovery paused`, sensitive: false, tone: "danger" };
  }
  return { text: gt`Needs your call`, sensitive: false, tone: "warning" };
}

function resolveBotAnchorSummaryText(
  data: AllEnvironmentsBotData,
  gt: ReturnType<typeof useGT>,
  defaultBotName: string,
): { readonly text: string; readonly sensitive: boolean } {
  const { visualState, aggregated, activeTarget, totalWorkingCount } = data;
  const botName = activeTarget?.botName ?? defaultBotName;
  const topTitle = aggregated.needsYou[0]?.item.targetTitle.trim() ?? "";

  if (visualState === "stuck") {
    return topTitle.length > 0
      ? { text: topTitle, sensitive: true }
      : { text: gt`Recovery paused`, sensitive: false };
  }
  if (visualState === "attention") {
    return topTitle.length > 0
      ? { text: topTitle, sensitive: true }
      : { text: gt`Needs your call`, sensitive: false };
  }
  if (visualState === "celebrate") {
    return { text: gt`All caught up`, sensitive: false };
  }
  if (visualState === "working") {
    if (totalWorkingCount > 0) {
      return {
        text: gt`${plural(
          { count: totalWorkingCount },
          {
            one: part`${{ count: totalWorkingCount }} active`,
            other: part`${{ count: totalWorkingCount }} active`,
          },
        )}`,
        sensitive: false,
      };
    }
    return { text: gt`Working`, sensitive: false };
  }
  if (visualState === "offline") {
    return { text: gt`Offline`, sensitive: false };
  }
  return { text: botName, sensitive: false };
}

export function resolveBotAnchorAriaLabel(
  data: AllEnvironmentsBotData,
  gt: ReturnType<typeof useGT>,
  defaultBotName: string = DEFAULT_BOT_NAME,
): string {
  const botName = data.activeTarget?.botName ?? defaultBotName;
  const pendingCount = data.aggregated.totalPendingCount;
  if (pendingCount > 0) {
    return gt`${{ name: botName }} · ${plural(
      { count: pendingCount },
      {
        one: part`${{ count: pendingCount }} pending`,
        other: part`${{ count: pendingCount }} pending`,
      },
    )}`;
  }
  if (data.visualState === "stuck") {
    return gt`${{ name: botName }} · Recovery paused`;
  }
  if (data.visualState === "working") {
    return data.totalWorkingCount > 0
      ? gt`${{ name: botName }} · ${plural(
          { count: data.totalWorkingCount },
          {
            one: part`${{ count: data.totalWorkingCount }} active`,
            other: part`${{ count: data.totalWorkingCount }} active`,
          },
        )}`
      : gt`${{ name: botName }} · Working`;
  }
  if (data.visualState === "celebrate") {
    return gt`${{ name: botName }} · All caught up`;
  }
  if (data.visualState === "offline") {
    return gt`${{ name: botName }} · Offline`;
  }
  return botName;
}

export function BotPetCountBadge({
  count,
  hasDanger,
  inline = false,
}: {
  readonly count: number;
  readonly hasDanger: boolean;
  readonly inline?: boolean | undefined;
}) {
  if (count <= 0) return null;
  const label = count > 99 ? "99+" : String(count);
  return (
    <span
      data-bot-pending-count={count}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-semibold leading-none tabular-nums",
        inline
          ? "h-4 min-w-4 px-1 text-2xs"
          : "pointer-events-none absolute -top-1 -right-1 h-4.5 min-w-4.5 px-1 text-2xs ring-2 ring-background",
        hasDanger ? "bg-destructive text-destructive-foreground" : "bg-warning text-background",
      )}
    >
      {label}
    </span>
  );
}

export function BotPetMicroBubble({
  bubble,
  ariaLabel,
  onClick,
  onPointerDown,
  maxWidthClassName = "max-w-[min(14rem,calc(100vw-8rem))]",
}: {
  readonly bubble: BotAnchorMicroBubbleCopy;
  readonly ariaLabel: string;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly onPointerDown?: ((event: PointerEvent<HTMLButtonElement>) => void) | undefined;
  readonly maxWidthClassName?: string | undefined;
}) {
  const dotClass =
    bubble.tone === "danger"
      ? "bg-destructive"
      : bubble.tone === "warning"
        ? "bg-warning"
        : "bg-success";
  const borderClass =
    bubble.tone === "danger"
      ? "border-destructive/35 hover:border-destructive/55"
      : bubble.tone === "warning"
        ? "border-warning/40 hover:border-warning/60"
        : "border-success/35 hover:border-success/55";

  return (
    <button
      type="button"
      data-bot-micro-bubble={bubble.tone}
      aria-label={ariaLabel}
      onPointerDown={onPointerDown}
      onClick={onClick}
      className={cn(
        "pointer-events-auto inline-flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-full border bg-popover/95 px-2.5 text-2xs font-medium text-foreground shadow-xs backdrop-blur-md transition-colors outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        borderClass,
        maxWidthClassName,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      <span data-privacy={bubble.sensitive ? "title" : undefined} className="min-w-0 truncate">
        {bubble.text}
      </span>
    </button>
  );
}

function topbarVariantForState(
  visualState: BotPetVisualState,
  open: boolean,
): "destructive-outline" | "warning-outline" | "secondary" | "outline" {
  if (visualState === "stuck") return "destructive-outline";
  if (visualState === "attention") return "warning-outline";
  if (open) return "secondary";
  return "outline";
}

export function BotTopbarCapsule({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const ownerWindow = useOwnerWindow();
  const pathname = useLocation({ select: (location) => location.pathname });
  if (ownerWindow !== window || pathname === "/bot") {
    return null;
  }
  return <BotTopbarCapsulePlacementGate environmentId={environmentId} />;
}

function BotTopbarCapsulePlacementGate({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const placement = useActiveBotEntryPlacement(environmentId);
  if (placement !== "topbar_capsule") {
    return null;
  }
  return <BotTopbarCapsuleActive environmentId={environmentId} />;
}

function BotTopbarCapsuleActive({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const defaultBotName = m(DEFAULT_BOT_NAME_MSG);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const ambientState = useBotAmbientState();
  const data = useAllEnvironmentsBotData({ preferredEnvironmentId: environmentId });

  if (data.activeTarget === null || data.placement !== "topbar_capsule") {
    return null;
  }

  const pendingCount = data.aggregated.totalPendingCount;
  const summary = resolveBotAnchorSummaryText(data, gt, defaultBotName);
  const ariaLabel = resolveBotAnchorAriaLabel(data, gt, defaultBotName);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "bot.panel.toggle");
  const tooltipLabel = shortcutLabel !== null ? `${ariaLabel} (${shortcutLabel})` : ariaLabel;

  return (
    <SharedTooltipTrigger
      side="bottom"
      label={tooltipLabel}
      render={
        <Button
          type="button"
          size="sm-pill"
          variant={topbarVariantForState(data.visualState, ambientState.open)}
          data-testid="bot-topbar-capsule"
          data-bot-anchor="topbar_capsule"
          aria-label={ariaLabel}
          aria-expanded={ambientState.open}
          aria-pressed={ambientState.open}
          className="max-w-64 shrink-0 [-webkit-app-region:no-drag]"
          onClick={() => toggleBotAmbientSheet()}
        />
      }
    >
      <BotPetIcon
        petStyle={data.effectivePetStyle}
        visualState={data.visualState}
        hideCornerCue={pendingCount > 0}
        iconClassName="size-[18px]"
      />
      <span
        data-privacy={summary.sensitive ? "title" : undefined}
        className="min-w-0 truncate text-xs max-sm:hidden @max-[480px]/chat-header:hidden"
      >
        {summary.text}
      </span>
      <BotPetCountBadge count={pendingCount} hasDanger={data.aggregated.hasDanger} inline />
      {shortcutLabel !== null ? (
        <span className="hidden shrink-0 @min-[38rem]/chat-header:inline-flex">
          <Kbd variant="subtle">{shortcutLabel}</Kbd>
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

export function BotCornerPet({
  environmentId,
  narrowBottomOffset,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly narrowBottomOffset?: number | undefined;
}) {
  const ownerWindow = useOwnerWindow();
  const pathname = useLocation({ select: (location) => location.pathname });
  if (ownerWindow !== window || pathname === "/bot") {
    return null;
  }
  return (
    <BotCornerPetPlacementGate
      environmentId={environmentId}
      narrowBottomOffset={narrowBottomOffset}
    />
  );
}

function BotCornerPetPlacementGate({
  environmentId,
  narrowBottomOffset,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly narrowBottomOffset?: number | undefined;
}) {
  const placement = useActiveBotEntryPlacement(environmentId);
  if (placement !== "corner_pet") {
    return null;
  }
  return (
    <BotCornerPetActive environmentId={environmentId} narrowBottomOffset={narrowBottomOffset} />
  );
}

function BotCornerPetActive({
  environmentId,
  narrowBottomOffset,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly narrowBottomOffset?: number | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const chatWidth = useClientSettings((settings) => settings.chatWidth);
  const ambientState = useBotAmbientState();
  const data = useAllEnvironmentsBotData({ preferredEnvironmentId: environmentId });
  const { hopping, hopNonce, triggerHop } = useBotPetHop();

  if (data.activeTarget === null || data.placement !== "corner_pet") {
    return null;
  }

  const pendingCount = data.aggregated.totalPendingCount;
  const ariaLabel = resolveBotAnchorAriaLabel(data, gt, m(DEFAULT_BOT_NAME_MSG));
  const microBubble = ambientState.open ? null : resolveBotAnchorMicroBubble(data, gt);

  const handleActivate = (event: MouseEvent<HTMLButtonElement>) => {
    triggerHop(event);
    toggleBotAmbientSheet();
  };

  const containerStyle: CSSProperties | undefined =
    narrowBottomOffset !== undefined
      ? ({ "--bot-corner-narrow-bottom": `${Math.max(16, narrowBottomOffset)}px` } as CSSProperties)
      : undefined;

  return (
    <div
      data-bot-anchor="corner_pet"
      style={containerStyle}
      className={cn(
        "pointer-events-none absolute right-2 bottom-(--bot-corner-narrow-bottom,1rem) z-30 flex flex-col items-end gap-1.5",
        chatWidth !== "full" &&
          "@min-[54rem]/chat-column:right-3 @min-[54rem]/chat-column:bottom-5",
      )}
    >
      {microBubble !== null ? (
        <BotPetMicroBubble
          bubble={microBubble}
          ariaLabel={ariaLabel}
          onClick={handleActivate}
          maxWidthClassName="max-w-52"
        />
      ) : null}
      <button
        type="button"
        data-testid="bot-corner-pet"
        aria-label={ariaLabel}
        aria-expanded={ambientState.open}
        aria-pressed={ambientState.open}
        onClick={handleActivate}
        className={cn(
          "pointer-events-auto relative inline-flex cursor-pointer items-center justify-center rounded-2xl p-1 text-foreground/90 outline-none transition-transform duration-150 ease-out hover:-translate-y-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
          hopping && "-translate-y-1.5",
          ambientState.open && "text-foreground",
        )}
      >
        <BotPetIcon
          petStyle={data.effectivePetStyle}
          visualState={data.visualState}
          hideCornerCue={pendingCount > 0}
          animated
          interactive
          jumpNonce={hopNonce}
          iconClassName="size-[42px]"
          spriteIconClassName="size-16"
        />
        <BotPetCountBadge count={pendingCount} hasDanger={data.aggregated.hasDanger} />
      </button>
    </div>
  );
}
