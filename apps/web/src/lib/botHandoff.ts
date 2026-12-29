import type { EnvironmentId } from "@t3tools/contracts";
import { msg, mSource } from "gt-react";

import type { ComposerImageAttachment } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";

export interface BotHandoffPayload {
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
}

/**
 * A hand-off clicked before the environment's Bot thread exists. Text and staged images are held
 * here (not in the composer, which needs a thread ref) until the Bot page ensures its thread.
 */
const pendingByEnvironment = new Map<string, BotHandoffPayload>();

// A Bot page already mounted on `view=router` keeps its environment and thread, so a queued
// hand-off would otherwise need a remount to be drained. The version lets it subscribe and react.
const listeners = new Set<() => void>();
let version = 0;

function revokeUnusedPreviewUrls(
  previous: ReadonlyArray<ComposerImageAttachment>,
  next: ReadonlyArray<ComposerImageAttachment>,
): void {
  if (previous.length === 0) return;
  const retained = new Set(next.map((image) => image.previewUrl));
  for (const image of previous) {
    if (image.previewUrl.startsWith("blob:") && !retained.has(image.previewUrl)) {
      URL.revokeObjectURL(image.previewUrl);
    }
  }
}

export function queueBotHandoff(
  environmentId: EnvironmentId,
  prompt: string,
  options?: { readonly images?: ReadonlyArray<ComposerImageAttachment> },
): void {
  const key = String(environmentId);
  const images = options?.images ? [...options.images] : [];
  const previous = pendingByEnvironment.get(key);
  if (previous !== undefined) {
    revokeUnusedPreviewUrls(previous.images, images);
  }
  pendingByEnvironment.set(key, { prompt, images });
  version += 1;
  for (const listener of listeners) listener();
}

/** Subscribes to queued hand-offs so a mounted Bot page can drain one without remounting. */
export function subscribeBotHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBotHandoffVersion(): number {
  return version;
}

export function takeBotHandoff(environmentId: EnvironmentId): BotHandoffPayload | null {
  const key = String(environmentId);
  const payload = pendingByEnvironment.get(key) ?? null;
  pendingByEnvironment.delete(key);
  return payload;
}

/**
 * Appends a hand-off to an unsent draft instead of replacing what the reader already typed. A blank
 * draft (or a blank incoming prompt) keeps the other side verbatim.
 */
export function mergeBotHandoffPrompt(
  existing: string | null | undefined,
  incoming: string,
): string {
  if (incoming.trim() === "") return existing ?? "";
  const current = existing ?? "";
  return current.trim() === "" ? incoming : `${current}\n\n${incoming}`;
}

export type BotHandoffIntent = "research" | "implement";

/** A structured instruction so the Bot knows the work item and what is being asked of it. */
export function buildBotWorkItemPrompt(
  input: {
    readonly title: string;
    readonly workItemId: string;
    readonly projectTitle?: string | undefined;
    readonly intent: BotHandoffIntent;
  },
  resolve: MessageResolver = mSource,
): string {
  const intro =
    input.intent === "research"
      ? resolve(msg`Research this work item and report the affected surface before changing code.`)
      : resolve(msg`Pick up this work item and drive it to delivery.`);
  return [
    intro,
    resolve(msg`Work item: ${{ title: input.title }}`),
    resolve(msg`Work item id: ${{ workItemId: input.workItemId }}`),
    ...(input.projectTitle ? [resolve(msg`Project: ${{ projectTitle: input.projectTitle }}`)] : []),
  ].join("\n");
}

/** A structured instruction for an external issue link the reader wants Bot to take over. */
export function buildBotIssuePrompt(
  input: {
    readonly title?: string | undefined;
    readonly provider: string;
    readonly issueId: string;
    readonly url: string;
    readonly intent: BotHandoffIntent;
  },
  resolve: MessageResolver = mSource,
): string {
  const intro =
    input.intent === "research"
      ? resolve(msg`Research this issue and report the affected surface before changing code.`)
      : resolve(msg`Pick up this issue and drive it through delivery.`);
  const issueLabel = input.title?.trim() || `#${input.issueId}`;
  return [
    intro,
    resolve(msg`Issue: ${{ issue: issueLabel }}`),
    resolve(msg`Tracker: ${{ provider: input.provider }}`),
    resolve(msg`Issue id: ${{ issueId: input.issueId }}`),
    resolve(msg`URL: ${{ url: input.url }}`),
  ].join("\n");
}
