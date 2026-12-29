import { isBotApprovalPreviewTruncated } from "@t3tools/client-runtime/bot-inbox";

import type { BotIndicatorState } from "../../lib/bot";

export { isBotApprovalPreviewTruncated };

export type BotPetVisualState =
  | "offline"
  | "stuck"
  | "attention"
  | "working"
  | "idle"
  | "celebrate";

/**
 * Single source of truth for Bot pet state:
 * `offline -> stuck -> attention -> celebrate -> working -> idle`.
 * Celebrate is transient and immediately yields to real blockers or offline states.
 */
export function deriveBotPetVisualState(input: {
  readonly online?: boolean;
  readonly stuck?: boolean;
  readonly pendingCount?: number;
  readonly working?: boolean;
  readonly celebrating?: boolean;
}): BotPetVisualState {
  if (input.online === false) return "offline";
  if (input.stuck === true) return "stuck";
  if ((input.pendingCount ?? 0) > 0) return "attention";
  if (input.celebrating === true) return "celebrate";
  if (input.working === true) return "working";
  return "idle";
}

export function indicatorToPetVisualState(status: BotIndicatorState): BotPetVisualState {
  switch (status) {
    case "attention":
      return "attention";
    case "working":
      return "working";
    case "idle":
      return "idle";
  }
}
