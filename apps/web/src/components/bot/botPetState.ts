import {
  DEFAULT_BOT_PET_STYLE,
  type BotPetStyle,
  type BotRouterInboxItem,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import type { BotIndicatorState } from "../../lib/bot";

export type BotPetVisualState =
  | "offline"
  | "stuck"
  | "attention"
  | "working"
  | "idle"
  | "celebrate";

/** Legacy alias kept while peer routes migrate off the removed linear-icon toggle. */
export type BotPetAppearance = BotPetStyle | "icon";

const APPROVAL_PREVIEW_TRUNCATION_THRESHOLD = 1580;

export function setBotPetAppearance(next: BotPetAppearance): void {
  const resolved: BotPetStyle = next === "pixel_cat" ? "pixel_cat" : DEFAULT_BOT_PET_STYLE;
  void updateClientSettings({ botPetStyleOverride: resolved });
}

export function useBotPetAppearance(): BotPetStyle {
  return useClientSettings((settings) => settings.botPetStyleOverride) ?? DEFAULT_BOT_PET_STYLE;
}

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

/**
 * Router approval previews cap commands around 1600 chars; prevent blind approval when a prompt
 * appears truncated or when live response capability is unavailable.
 */
export function isBotApprovalPreviewTruncated(item: BotRouterInboxItem): boolean {
  if (item.kind !== "approval") return false;
  const prompt = item.approval?.prompt?.trim() ?? "";
  if (prompt.length >= APPROVAL_PREVIEW_TRUNCATION_THRESHOLD) return true;
  return prompt.length >= 1200 && (prompt.endsWith("…") || prompt.endsWith("..."));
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
      return item.delivery?.reason === "delivery_exception" ||
        item.delivery?.reason === "sync_error"
        ? msg`Delivery needs your attention before finishing`
        : msg`Review and confirm this delivery scope?`;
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
