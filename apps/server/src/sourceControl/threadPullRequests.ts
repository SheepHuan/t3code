import type {
  PullRequestAutoMergeStopReason,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

export function canonicalPullRequestKeyFromUrl(url: string): ThreadPullRequestKey | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
  if (parsed === null) return null;
  const { host, repository, number, authority } = parsed.link;
  return normalizeThreadPullRequestKey({
    host,
    repository,
    number,
    ...(authority === undefined ? {} : { authority }),
    url,
  });
}

export function pullRequestUrlsMatch(leftUrl: string, rightUrl: string): boolean {
  if (leftUrl === rightUrl) return true;
  const left = canonicalPullRequestKeyFromUrl(leftUrl);
  const right = canonicalPullRequestKeyFromUrl(rightUrl);
  if (left === null || right === null) return false;
  return threadPullRequestKeysEqual(
    { ...left, target: undefined },
    { ...right, target: undefined },
  );
}

export function pullRequestUrlMatchesLink(url: string, link: ThreadPullRequestLink): boolean {
  if (link.url === url) return true;
  const canonical = canonicalPullRequestKeyFromUrl(url);
  if (canonical === null) return false;
  return threadPullRequestKeysEqual(
    { ...link, target: undefined },
    { ...canonical, target: undefined },
  );
}

const REWATCHABLE_AUTO_MERGE_STOP_REASONS: ReadonlySet<PullRequestAutoMergeStopReason> = new Set([
  "checks-failed",
  "checks-awaiting-approval",
  "no-checks",
  "conflicting",
  "needs-rebase",
  "changes-requested",
  "new-comments",
  "head-changed",
  "merge-queue-removed",
  "merge-failed",
]);

/**
 * True when a PR link lost its watch only because server auto-merge was cancelled for an open-PR
 * condition (not an explicit unwatch, terminal/draft transition, or unreadable host failure).
 */
export function isRewatchableAutoMergeCancellation(
  link: Pick<ThreadPullRequestLink, "watch" | "endedWatch" | "autoMergeOutcome">,
): boolean {
  if (
    link.watch !== undefined ||
    link.endedWatch === undefined ||
    link.autoMergeOutcome?.status !== "cancelled" ||
    link.autoMergeOutcome.reason === undefined ||
    !REWATCHABLE_AUTO_MERGE_STOP_REASONS.has(link.autoMergeOutcome.reason)
  ) {
    return false;
  }
  const endedStartedAtMs = Date.parse(link.endedWatch.startedAt);
  const outcomeAtMs = Date.parse(link.autoMergeOutcome.at);
  return (
    !Number.isNaN(endedStartedAtMs) && !Number.isNaN(outcomeAtMs) && endedStartedAtMs <= outcomeAtMs
  );
}
