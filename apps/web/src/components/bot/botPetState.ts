import { isBotApprovalPreviewTruncated } from "@t3tools/client-runtime/bot-inbox";
import { type BotRouterInboxItem } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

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

export function botDecisionQuestionMsg(item: BotRouterInboxItem): string | Msg {
  switch (item.kind) {
    case "approval":
      return isBotApprovalPreviewTruncated(item)
        ? msg`Command preview is truncated. Inspect the full command in the thread.`
        : msg`Allow this command to run?`;
    case "user_input":
      return msg`Answer this agent question to continue`;
    case "watchdog_circuit_open":
      return msg`Automatic retries paused. Resume and retry?`;
    case "watchdog_confirmation":
      return msg`Confirm recovery for this stalled thread?`;
    case "triage_proposal":
      return msg`Start a supervised thread for this newly assigned issue?`;
    case "delivery_attention":
      if (
        item.delivery?.reason === "delivery_exception" ||
        item.delivery?.reason === "sync_error"
      ) {
        return msg`Delivery needs your attention before finishing`;
      }
      if (item.delivery?.reason === "awaiting_plan") {
        return msg`Create or bind an MCM release plan?`;
      }
      return msg`Review and confirm this delivery scope?`;
    case "issue_create_confirm":
      return msg`Confirm creating this issue?`;
    case "lane_attention":
      return msg`Supervision flagged an item for your review`;
    case "milestone_ready":
      return msg`Milestone ready for review`;
    case "mention":
      return msg`New mention in this thread`;
  }
}
