import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import type { MouseEvent, PointerEvent } from "react";

import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import {
  BotPetCountBadge,
  BotPetMicroBubble,
  resolveBotAnchorAriaLabel,
  resolveBotAnchorMicroBubble,
  useBotPetHop,
} from "./BotAmbientAnchors";
import { toggleBotAmbientSheet, useBotAmbientState } from "./botAmbientStore";
import { BotPetIcon } from "./BotPetIcon";
import { useActiveBotEntryPlacement, useAllEnvironmentsBotData } from "./useAllEnvironmentsBotData";

export function BotComposerBadge(props: {
  /** Whether the stash badge already claims the right shoulder beside the composer. */
  readonly hasLeadingShoulder: boolean;
  /** The active thread's environment; prefers that environment when picking the primary Bot. */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Hides the perched pet when top banners, pending questions, or completion menus claim the dock. */
  readonly hidden?: boolean | undefined;
}) {
  const ownerWindow = useOwnerWindow();
  const pathname = useLocation({ select: (location) => location.pathname });

  if (props.hidden || ownerWindow !== window || pathname === "/bot") {
    return null;
  }

  return (
    <BotComposerBadgePlacementGate
      hasLeadingShoulder={props.hasLeadingShoulder}
      environmentId={props.environmentId}
    />
  );
}

function BotComposerBadgePlacementGate(props: {
  readonly hasLeadingShoulder: boolean;
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const placement = useActiveBotEntryPlacement(props.environmentId);
  if (placement !== "composer_pet") {
    return null;
  }
  return (
    <BotComposerBadgeActive
      hasLeadingShoulder={props.hasLeadingShoulder}
      environmentId={props.environmentId}
    />
  );
}

function BotComposerBadgeActive(props: {
  readonly hasLeadingShoulder: boolean;
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const ambientState = useBotAmbientState();
  const data = useAllEnvironmentsBotData({ preferredEnvironmentId: props.environmentId });
  const { hopping, hopNonce, triggerHop } = useBotPetHop();

  if (data.activeTarget === null || data.placement !== "composer_pet") {
    return null;
  }

  const pendingCount = data.aggregated.totalPendingCount;
  const ariaLabel = resolveBotAnchorAriaLabel(data, gt, m(DEFAULT_BOT_NAME_MSG));
  const microBubble = ambientState.open ? null : resolveBotAnchorMicroBubble(data, gt);

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  const handleActivate = (event: MouseEvent<HTMLButtonElement>) => {
    triggerHop(event);
    toggleBotAmbientSheet();
  };

  return (
    <div
      data-bot-anchor="composer_pet"
      data-bot-composer-pet="true"
      className={cn(
        "pointer-events-none absolute bottom-[calc(100%-3px)] z-20 flex items-end gap-1.5",
        props.hasLeadingShoulder ? "right-28" : "right-4",
      )}
    >
      {microBubble !== null ? (
        <div className="mb-1.5">
          <BotPetMicroBubble
            bubble={microBubble}
            ariaLabel={ariaLabel}
            onPointerDown={handlePointerDown}
            onClick={handleActivate}
          />
        </div>
      ) : null}
      <button
        type="button"
        data-testid="bot-composer-badge"
        aria-label={ariaLabel}
        aria-expanded={ambientState.open}
        aria-pressed={ambientState.open}
        onPointerDown={handlePointerDown}
        onClick={handleActivate}
        className={cn(
          "pointer-events-auto relative inline-flex cursor-pointer items-end justify-center rounded-xl text-foreground/90 outline-none transition-transform duration-150 ease-out hover:-translate-y-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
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
          iconClassName="size-9"
          spriteIconClassName="size-[52px]"
        />
        <BotPetCountBadge count={pendingCount} hasDanger={data.aggregated.hasDanger} />
      </button>
    </div>
  );
}
