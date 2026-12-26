import {
  changeRequestWebTarget,
  projectChangeRequestUrl,
} from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  PullRequestDetail,
  type PullRequestRef,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const UNDATED_PULL_REQUEST_UPDATED_AT = "1970-01-01T00:00:00.000Z";

export interface PullRequestSnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PullRequestDetailSnapshotRef {
  readonly host?: string | undefined;
  readonly target?: PullRequestRef["target"];
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
}

export function resolvePullRequestReferenceHost(
  reference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestRef {
  if (!identity?.provider || reference.target !== undefined) return reference;
  const host = sourceControlClients.get(identity.provider).checkoutChangeRequestHost(identity);
  if (host === null || (reference.host !== undefined && reference.host !== host)) return reference;
  const target = changeRequestWebTarget(
    { ...reference, host },
    projectChangeRequestUrl(identity, reference.repository, reference.number) ?? undefined,
  );
  return { ...reference, host, ...(target === undefined ? {} : { target }) };
}

const pullRequestDetailSnapshotKey = (
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
) =>
  reference.target !== undefined
    ? `t3.pullRequests.detail:${JSON.stringify([environmentId, reference.projectId, reference.target.provider, reference.target.origin, reference.repository.toLowerCase(), reference.number])}`
    : reference.host
      ? `t3.pullRequests.detail:${JSON.stringify([environmentId, reference.projectId, reference.host.toLowerCase(), reference.repository.toLowerCase(), reference.number])}`
      : `t3.pullRequests.detail:${environmentId}:${reference.projectId}:${reference.repository}#${reference.number}`;

const decodeDetailSnapshot = Schema.decodeUnknownOption(PullRequestDetail);

export function resolveDisplayedPullRequestDetail(input: {
  readonly live: PullRequestDetail | null;
  readonly cached: PullRequestDetail | null;
  readonly reference: PullRequestDetailSnapshotRef;
}): PullRequestDetail | null {
  if (input.live !== null) return input.live;
  if (
    input.cached === null ||
    input.cached.projectId !== input.reference.projectId ||
    input.cached.repository.toLowerCase() !== input.reference.repository.toLowerCase() ||
    input.cached.number !== input.reference.number
  ) {
    return null;
  }
  if (input.reference.target !== undefined) {
    const target = changeRequestWebTarget(input.reference, input.cached.url);
    return target?.provider === input.reference.target.provider &&
      target.origin === input.reference.target.origin &&
      input.cached.provider === target.provider
      ? input.cached
      : null;
  }
  if (input.reference.host === undefined) return input.cached;
  const link = sourceControlClients.parseChangeRequestUrl(input.cached.url)?.link;
  return link !== undefined && (link.authority ?? link.host) === input.reference.host.toLowerCase()
    ? input.cached
    : null;
}

export function readPullRequestDetailSnapshot(
  storage: PullRequestSnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
): PullRequestDetail | null {
  try {
    const raw =
      storage?.getItem(pullRequestDetailSnapshotKey(environmentId, reference)) ??
      (reference.target === undefined
        ? null
        : storage?.getItem(
            pullRequestDetailSnapshotKey(environmentId, { ...reference, target: undefined }),
          )) ??
      (reference.host === undefined
        ? null
        : storage?.getItem(
            pullRequestDetailSnapshotKey(environmentId, {
              ...reference,
              host: undefined,
              target: undefined,
            }),
          ));
    if (!raw) return null;
    const decoded = decodeDetailSnapshot(JSON.parse(raw));
    return decoded._tag === "Some"
      ? resolveDisplayedPullRequestDetail({ live: null, cached: decoded.value, reference })
      : null;
  } catch {
    return null;
  }
}

const PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY = "t3.pullRequests.recentDetails";
const PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT = 20;

function readPullRequestDetailSnapshotIndex(storage: PullRequestSnapshotStorage): string[] {
  try {
    const keys: unknown = JSON.parse(
      storage.getItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY) ?? "[]",
    );
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

export function writePullRequestDetailSnapshot(
  storage: PullRequestSnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
  detail: PullRequestDetail,
): void {
  if (!storage) return;
  try {
    const key = pullRequestDetailSnapshotKey(environmentId, reference);
    const recent = readPullRequestDetailSnapshotIndex(storage).filter((entry) => entry !== key);
    recent.push(key);
    for (const evicted of recent.splice(0, recent.length - PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT)) {
      storage.removeItem(evicted);
    }
    storage.setItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY, JSON.stringify(recent));
    storage.setItem(key, JSON.stringify(detail));
  } catch {}
}
