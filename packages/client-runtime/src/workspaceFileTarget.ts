import {
  resolveWorkspaceCwd,
  resolveWorkspaceSummaryBinding,
  type ThreadWorkspaceRevision,
  type WorkspaceExecutionResource,
} from "@t3tools/contracts";
import { isHostPath, isWindowsAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

export type WorkspaceFileTargetWorkspace = Pick<
  ThreadWorkspaceRevision,
  "bindings" | "primaryRootId" | "containerPath" | "resources"
>;

export interface WorkspaceFileTarget {
  readonly repository: WorkspaceExecutionResource | undefined;
  readonly matchedRepository: boolean;
  readonly cwd: string | undefined;
  readonly relativePath: string | null;
}

export function joinHostPath(folder: string, relativePath: string): string {
  const separator = isWindowsAbsolutePath(folder) ? "\\" : "/";
  const root = separator === "/" ? folder : folder.replaceAll("/", separator);
  const base = root.endsWith(separator) ? root : `${root}${separator}`;
  return base + relativePath.split("/").join(separator);
}

export function qualifyWorkspaceFilePath(
  basePath: string | undefined,
  relativePath: string,
): string {
  if (!basePath || isHostPath(relativePath)) return relativePath;
  if (relativePath === "" || relativePath === ".") return basePath;
  return joinHostPath(basePath, relativePath);
}

export function workspaceRepositoryLabel(
  workspace: Pick<ThreadWorkspaceRevision, "bindings">,
  resource: Pick<WorkspaceExecutionResource, "id" | "name">,
): string {
  return (
    workspace.bindings
      .filter((binding) => binding.resourceId === resource.id)
      .map((binding) => binding.alias)
      .join(" / ") || resource.name
  );
}

function matchResourceForHostPath(
  resources: ReadonlyArray<WorkspaceExecutionResource>,
  hostPath: string,
): {
  readonly repository: WorkspaceExecutionResource;
  readonly relativePath: string | null;
} | null {
  let best: {
    readonly repository: WorkspaceExecutionResource;
    readonly relativePath: string | null;
    readonly rootLength: number;
  } | null = null;
  for (const resource of resources) {
    const relative = workspaceRelativeFilePath(hostPath, resource.checkoutRoot);
    if (relative === null) continue;
    const rootLength = resource.checkoutRoot.length;
    if (best === null || rootLength > best.rootLength) {
      best = {
        repository: resource,
        relativePath: relative === "." ? null : relative,
        rootLength,
      };
    }
  }
  return best ? { repository: best.repository, relativePath: best.relativePath } : null;
}

function matchWorkspaceAliasPath(
  workspace: Pick<ThreadWorkspaceRevision, "bindings" | "resources">,
  normalizedRelativePath: string,
): {
  readonly repository: WorkspaceExecutionResource;
  readonly relativePath: string | null;
} | null {
  let best: {
    readonly repository: WorkspaceExecutionResource;
    readonly relativePath: string | null;
    readonly aliasLength: number;
  } | null = null;
  for (const binding of workspace.bindings) {
    const alias = binding.alias.replace(/^[/\\]+|[/\\]+$/g, "");
    if (alias.length === 0) continue;
    const windows = isWindowsAbsolutePath(binding.executionPath);
    const comparePath = windows ? normalizedRelativePath.toLowerCase() : normalizedRelativePath;
    const compareAlias = windows ? alias.toLowerCase() : alias;
    let remainder: string | null = null;
    if (comparePath === compareAlias) {
      remainder = "";
    } else if (
      comparePath.startsWith(`${compareAlias}/`) ||
      (windows && comparePath.startsWith(`${compareAlias}\\`))
    ) {
      remainder = normalizedRelativePath.slice(alias.length + 1);
    }
    if (remainder === null) continue;
    const resource = workspace.resources.find((candidate) => candidate.id === binding.resourceId);
    if (!resource) continue;
    const candidateHostPath =
      remainder.length > 0 ? joinHostPath(binding.executionPath, remainder) : binding.executionPath;
    const relative = workspaceRelativeFilePath(candidateHostPath, resource.checkoutRoot);
    if (relative === null) continue;
    if (best === null || alias.length > best.aliasLength) {
      best = {
        repository: resource,
        relativePath: relative === "." ? null : relative,
        aliasLength: alias.length,
      };
    }
  }
  return best ? { repository: best.repository, relativePath: best.relativePath } : null;
}

export function resolveWorkspaceFileTarget(input: {
  readonly workspace: WorkspaceFileTargetWorkspace | null | undefined;
  readonly workspaceRoot: string | undefined;
  readonly requestedPath: string | null;
}): WorkspaceFileTarget {
  const { workspace, workspaceRoot, requestedPath } = input;
  if (!workspace) {
    return {
      repository: undefined,
      matchedRepository: false,
      cwd: workspaceRoot,
      relativePath: requestedPath === "." ? null : requestedPath,
    };
  }
  const summaryBinding = resolveWorkspaceSummaryBinding(workspace);
  const defaultRepository =
    workspace.resources.find((resource) => resource.id === summaryBinding?.resourceId) ??
    workspace.resources[0];
  const defaultCwd = defaultRepository?.checkoutRoot ?? workspaceRoot;
  if (requestedPath === null || requestedPath === "." || requestedPath === "") {
    return {
      repository: defaultRepository,
      matchedRepository: false,
      cwd: defaultCwd,
      relativePath: null,
    };
  }
  if (isHostPath(requestedPath)) {
    const matched = matchResourceForHostPath(workspace.resources, requestedPath);
    if (matched) {
      return {
        repository: matched.repository,
        matchedRepository: true,
        cwd: matched.repository.checkoutRoot,
        relativePath: matched.relativePath,
      };
    }
    return {
      repository: defaultRepository,
      matchedRepository: false,
      cwd: defaultCwd,
      relativePath: requestedPath,
    };
  }
  const normalizedRelative = requestedPath.replace(/^(?:\.[\\/]+)+/, "");
  const baseRoot = workspaceRoot ?? resolveWorkspaceCwd(workspace);
  if (baseRoot && normalizedRelative.length > 0) {
    const matched = matchResourceForHostPath(
      workspace.resources,
      joinHostPath(baseRoot, normalizedRelative),
    );
    if (matched) {
      return {
        repository: matched.repository,
        matchedRepository: true,
        cwd: matched.repository.checkoutRoot,
        relativePath: matched.relativePath,
      };
    }
  }
  if (workspace.bindings.length > 1 && normalizedRelative.length > 0) {
    const matched = matchWorkspaceAliasPath(workspace, normalizedRelative);
    if (matched) {
      return {
        repository: matched.repository,
        matchedRepository: true,
        cwd: matched.repository.checkoutRoot,
        relativePath: matched.relativePath,
      };
    }
  }
  return {
    repository: defaultRepository,
    matchedRepository: false,
    cwd: summaryBinding === undefined && baseRoot !== undefined ? baseRoot : defaultCwd,
    relativePath: requestedPath,
  };
}

export function resolveWorkspaceHostFilePath(input: {
  readonly workspace: WorkspaceFileTargetWorkspace | null | undefined;
  readonly workspaceRoot: string | undefined;
  readonly requestedPath: string;
}): string | null {
  const target = resolveWorkspaceFileTarget(input);
  if (!target.matchedRepository || !target.cwd) return null;
  return target.relativePath === null
    ? target.cwd
    : qualifyWorkspaceFilePath(target.cwd, target.relativePath);
}
