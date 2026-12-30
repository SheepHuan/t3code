import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ProjectId,
  type ProjectWorkspaceConfig,
  type RepositoryIdentity,
} from "@t3tools/contracts";

import {
  buildRootsFromSelectedProjects,
  resolveDraftProjectSelection,
  type ResolvedDraftProjectSelection,
} from "../operations/createWorkspace.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  findSameRepositoryFolderProject,
  isPickableProjectMember,
  isRepositoryRootProject,
} from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { isMultiRootProject, isScratchLikeProject } from "./repositoryScopePicker.ts";

export interface RequiredSessionRepository {
  readonly repositoryKey: string;
  readonly identity: RepositoryIdentity;
  readonly sourceProject: EnvironmentProject | null;
}

export type SessionRepositoryRequirements =
  | {
      readonly kind: "portable";
      readonly repositories: readonly RequiredSessionRepository[];
    }
  | {
      readonly kind: "non-portable";
    };

export function isMultiRepoSession(
  activeProject: Pick<EnvironmentProject, "workspaceConfig"> | null,
  selectedProjectIds?: readonly ProjectId[] | null,
): boolean {
  return (
    (selectedProjectIds?.length ?? 0) >= 2 ||
    (activeProject !== null && isMultiRootProject(activeProject))
  );
}

function buildSingleRepoLookupForEnvironment(
  environmentId: EnvironmentId,
  allProjects: readonly EnvironmentProject[],
): Map<string, EnvironmentProject> {
  const byPath = new Map<string, EnvironmentProject>();
  for (const project of allProjects) {
    if (
      project.environmentId !== environmentId ||
      isScratchLikeProject(project) ||
      isMultiRootProject(project)
    ) {
      continue;
    }
    const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
    if (!normalizedPath) continue;
    const existing = byPath.get(normalizedPath);
    if (existing === undefined) {
      byPath.set(normalizedPath, project);
      continue;
    }
    const existingScore =
      (isPickableProjectMember(existing) ? 2 : 0) + (existing.repositoryIdentity !== null ? 1 : 0);
    const candidateScore =
      (isPickableProjectMember(project) ? 2 : 0) + (project.repositoryIdentity !== null ? 1 : 0);
    if (candidateScore > existingScore) {
      byPath.set(normalizedPath, project);
    }
  }
  return byPath;
}

/**
 * Resolves the portable Git repositories required by the current session (single-repo project,
 * saved multi-root workspace, or ad-hoc multi-repo draft). Returns `non-portable` when any
 * required folder lacks a Git repository identity.
 */
export function resolveRequiredSessionRepositories(input: {
  readonly activeProject: EnvironmentProject | null;
  readonly allProjects: readonly EnvironmentProject[];
  readonly selectedProjectIds?: readonly ProjectId[] | null | undefined;
  readonly threadWorkspaceBindings?: readonly { readonly sourcePathAtBind: string }[] | undefined;
  readonly threadWorkspaceConfiguration?: ProjectWorkspaceConfig | undefined;
}): SessionRepositoryRequirements | null {
  const { activeProject, allProjects } = input;
  if (activeProject === null || isScratchLikeProject(activeProject)) {
    return null;
  }

  const singleRepoByPath = buildSingleRepoLookupForEnvironment(
    activeProject.environmentId,
    allProjects,
  );
  const activeWorkspaceRootNormalized = normalizeProjectPathForComparison(
    activeProject.workspaceRoot,
  );

  const lookupSourceRepo = (
    sourcePath: string,
  ): {
    readonly identity: RepositoryIdentity;
    readonly sourceProject: EnvironmentProject | null;
  } | null => {
    const normalized = normalizeProjectPathForComparison(sourcePath);
    if (!normalized) return null;
    const matched = singleRepoByPath.get(normalized);
    if (matched?.repositoryIdentity) {
      return { identity: matched.repositoryIdentity, sourceProject: matched };
    }
    if (normalized === activeWorkspaceRootNormalized && activeProject.repositoryIdentity) {
      return {
        identity: activeProject.repositoryIdentity,
        sourceProject: isMultiRootProject(activeProject) ? null : activeProject,
      };
    }
    return null;
  };

  let sourcePaths: string[] | null = null;

  if (input.selectedProjectIds && input.selectedProjectIds.length >= 2) {
    const byId = new Map<ProjectId, EnvironmentProject>();
    for (const project of allProjects) {
      if (
        project.environmentId === activeProject.environmentId &&
        isPickableProjectMember(project) &&
        !isScratchLikeProject(project)
      ) {
        byId.set(project.id, project);
      }
    }
    const orderedSelected = input.selectedProjectIds.flatMap((id) => {
      const found = byId.get(id);
      return found ? [found] : [];
    });
    if (orderedSelected.length !== input.selectedProjectIds.length) {
      return { kind: "non-portable" };
    }
    const flattened = buildRootsFromSelectedProjects(orderedSelected);
    if (flattened === null) return { kind: "non-portable" };
    sourcePaths = flattened.roots.map((root) => root.sourcePath);
  }

  if (
    sourcePaths === null &&
    input.threadWorkspaceBindings &&
    input.threadWorkspaceBindings.length > 0
  ) {
    sourcePaths = input.threadWorkspaceBindings.map((binding) => binding.sourcePathAtBind);
  }

  if (
    sourcePaths === null &&
    input.threadWorkspaceConfiguration &&
    input.threadWorkspaceConfiguration.roots.length > 0
  ) {
    sourcePaths = input.threadWorkspaceConfiguration.roots
      .filter((root) => root.defaultSelected !== false)
      .map((root) => root.sourcePath);
  }

  if (sourcePaths === null && isMultiRootProject(activeProject)) {
    sourcePaths = activeProject
      .workspaceConfig!.roots.filter((root) => root.defaultSelected !== false)
      .map((root) => root.sourcePath);
  }

  if (sourcePaths === null) {
    if (activeProject.repositoryIdentity) {
      return {
        kind: "portable",
        repositories: [
          {
            repositoryKey: repositoryGroupingKeyOf(activeProject.repositoryIdentity),
            identity: activeProject.repositoryIdentity,
            sourceProject: activeProject,
          },
        ],
      };
    }
    const singleRootPath =
      activeProject.workspaceConfig?.roots.length === 1
        ? activeProject.workspaceConfig.roots[0]!.sourcePath
        : activeProject.workspaceRoot;
    sourcePaths = [singleRootPath];
  }

  const seen = new Set<string>();
  const repositories: RequiredSessionRepository[] = [];
  for (const sourcePath of sourcePaths) {
    const resolved = lookupSourceRepo(sourcePath);
    if (resolved === null) {
      return { kind: "non-portable" };
    }
    const repositoryKey = repositoryGroupingKeyOf(resolved.identity);
    if (seen.has(repositoryKey)) continue;
    seen.add(repositoryKey);
    repositories.push({
      repositoryKey,
      identity: resolved.identity,
      sourceProject: resolved.sourceProject,
    });
  }

  if (repositories.length === 0) return { kind: "non-portable" };
  return { kind: "portable", repositories };
}

/**
 * Checks whether `targetEnvironmentId` already has every repository in `required`. When it does,
 * delegates to `resolveDraftProjectSelection` so single-repo projects and existing multi-repo
 * groups are reused, and new multi-repo combinations compose cleanly through tagrepo.
 */
export function resolveTargetEnvironmentSessionMatch<TProject extends EnvironmentProject>(input: {
  readonly required: readonly RequiredSessionRepository[];
  readonly targetEnvironmentId: EnvironmentId;
  readonly allProjects: readonly TProject[];
  readonly sameFolder?: boolean;
  readonly supportsMultiRepositoryWorkspaces?: boolean;
  readonly canCreateWorkspace?: boolean;
  readonly includeSetupScripts?: boolean;
}): ResolvedDraftProjectSelection<TProject> | null {
  if (input.required.length === 0) return null;

  const targetEnvProjects: TProject[] = [];
  const targetSingleRepoProjects: TProject[] = [];
  for (const project of input.allProjects) {
    if (
      project.environmentId !== input.targetEnvironmentId ||
      !isPickableProjectMember(project) ||
      isScratchLikeProject(project)
    ) {
      continue;
    }
    targetEnvProjects.push(project);
    if (!isMultiRootProject(project)) {
      targetSingleRepoProjects.push(project);
    }
  }

  const matchedProjects: TProject[] = [];
  const seenProjectIds = new Set<ProjectId>();
  for (const req of input.required) {
    const candidates = targetSingleRepoProjects.filter(
      (project) =>
        project.repositoryIdentity != null &&
        repositoryGroupingKeyOf(project.repositoryIdentity) === req.repositoryKey,
    );
    if (candidates.length === 0) return null;

    const picked =
      (input.sameFolder && req.sourceProject !== null
        ? findSameRepositoryFolderProject(req.sourceProject, candidates)
        : undefined) ??
      candidates.find(isRepositoryRootProject) ??
      candidates[0]!;

    if (!seenProjectIds.has(picked.id)) {
      seenProjectIds.add(picked.id);
      matchedProjects.push(picked);
    }
  }

  if (matchedProjects.length === 0) return null;
  if (input.required.length >= 2 && input.supportsMultiRepositoryWorkspaces === false) {
    return null;
  }

  const resolved = resolveDraftProjectSelection(
    matchedProjects,
    targetEnvProjects,
    input.includeSetupScripts !== undefined
      ? { includeSetupScripts: input.includeSetupScripts }
      : undefined,
  );
  if (resolved === null) return null;
  if (resolved.kind === "adhoc-group" && input.canCreateWorkspace === false) {
    return null;
  }
  return resolved;
}
