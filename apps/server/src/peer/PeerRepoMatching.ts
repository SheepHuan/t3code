import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import type * as Tool from "effect/ai/Tool";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";

const PEER_PROJECT_MATCH_CONCURRENCY = 4;
const PEER_PROJECT_MATCH_TIMEOUT = Duration.seconds(5);
const PEER_PROJECT_LIST_MAX_PAGES = 20;

export interface MatchingRepoResolution {
  readonly canonicalKey: string | undefined;
  readonly matchingRepoEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly remoteProjectIdByEnvironment: ReadonlyMap<EnvironmentId, ProjectId>;
}

const EMPTY_RESOLUTION: MatchingRepoResolution = {
  canonicalKey: undefined,
  matchingRepoEnvironmentIds: new Set(),
  remoteProjectIdByEnvironment: new Map(),
};

/**
 * Resolves which candidate peer environments hold a unique project matching `sourceProjectId`'s
 * repository identity, with bounded concurrency and per-peer timeouts, so routing can prefer
 * matching-repo peers and reuse the resolved remote `ProjectId`.
 */
export const resolveMatchingRepoEnvironments = Effect.fn(
  "PeerRepoMatching.resolveMatchingRepoEnvironments",
)(function* (input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly sourceProjectId: ProjectId;
  readonly candidateEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly forwarding: PeerForwarding.PeerForwarding["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly repositoryIdentities?:
    | RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]
    | undefined;
}): Effect.fn.Return<MatchingRepoResolution> {
  const uniqueEnvIds = Array.from(new Set(input.candidateEnvironmentIds));
  if (uniqueEnvIds.length === 0) return EMPTY_RESOLUTION;

  const sourceProject = yield* input.projects.getById(input.sourceProjectId).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  if (sourceProject === undefined || (sourceProject.workspaceConfig?.roots.length ?? 0) >= 2) {
    return EMPTY_RESOLUTION;
  }

  // Prefer live repository identity resolution over the cached project field so cold caches still match.
  const repositoryIdentity =
    (input.repositoryIdentities === undefined
      ? undefined
      : ((yield* input.repositoryIdentities
          .resolve(sourceProject.workspaceRoot)
          .pipe(Effect.orElseSucceed(() => undefined))) ?? undefined)) ??
    sourceProject.repositoryIdentity ??
    undefined;

  if (repositoryIdentity === undefined) {
    return EMPTY_RESOLUTION;
  }

  const results = yield* Effect.forEach(
    uniqueEnvIds,
    (environmentId) =>
      Effect.gen(function* () {
        const rows: Array<ProjectListRow> = [];
        let cursor: number | null = 0;
        let pages = 0;
        while (cursor !== null && pages < PEER_PROJECT_LIST_MAX_PAGES) {
          const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
            yield* input.forwarding.call(
              input.scope,
              ProjectToolkit.tools.t3_project_list,
              environmentId,
              { cursor, limit: 100 },
            );
          rows.push(...listed.projects);
          cursor = listed.nextCursor;
          pages += 1;
        }
        const matches = projectsWithRepository(rows, repositoryIdentity);
        return matches.length === 1
          ? ({ environmentId, projectId: matches[0]!.id } as const)
          : undefined;
      }).pipe(
        Effect.timeoutOption(PEER_PROJECT_MATCH_TIMEOUT),
        Effect.map((opt) => Option.getOrUndefined(opt)),
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: PEER_PROJECT_MATCH_CONCURRENCY },
  );

  const matchingRepoEnvironmentIds = new Set<EnvironmentId>();
  const remoteProjectIdByEnvironment = new Map<EnvironmentId, ProjectId>();
  for (const entry of results) {
    if (entry === undefined) continue;
    matchingRepoEnvironmentIds.add(entry.environmentId);
    remoteProjectIdByEnvironment.set(entry.environmentId, entry.projectId);
  }

  return {
    canonicalKey: repositoryIdentity.canonicalKey,
    matchingRepoEnvironmentIds,
    remoteProjectIdByEnvironment,
  };
});
