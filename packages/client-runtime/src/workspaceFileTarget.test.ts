import {
  ExecutionResourceId,
  RepositoryStoreId,
  WorkspaceRootId,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  qualifyWorkspaceFilePath,
  resolveWorkspaceFileTarget,
  resolveWorkspaceHostFilePath,
} from "./workspaceFileTarget.ts";

const makeResource = (id: string, name: string, checkoutRoot: string) => ({
  id: ExecutionResourceId.make(id),
  storeId: RepositoryStoreId.make(`store-${id}`),
  name,
  checkoutRoot,
  identity: {
    checkoutRoot,
    gitDir: `${checkoutRoot}/.git`,
    commonDir: `/repos/${name}/.git`,
    gitDirIdentity: `git-${id}`,
    commonDirIdentity: `common-${id}`,
  },
  ownership: "managed" as const,
  generation: 1,
});

const makeBinding = (
  rootId: string,
  alias: string,
  resourceId: string,
  executionPath: string,
  relativeSubpath = "",
) => ({
  rootId: WorkspaceRootId.make(rootId),
  alias,
  description: "",
  accessIntent: "write" as const,
  resourceId: ExecutionResourceId.make(resourceId),
  relativeSubpath,
  sourcePathAtBind: `/repos/${alias}`,
  executionPath,
  launchBaseRef: null,
  launchBaseCommit: null,
  launchBranch: null,
});

describe("qualifyWorkspaceFilePath", () => {
  it("keeps host paths untouched and resolves root or relative paths against basePath", () => {
    expect(qualifyWorkspaceFilePath("/work/repo", "/tmp/other.ts")).toBe("/tmp/other.ts");
    expect(qualifyWorkspaceFilePath("/work/repo", "")).toBe("/work/repo");
    expect(qualifyWorkspaceFilePath("/work/repo", ".")).toBe("/work/repo");
    expect(qualifyWorkspaceFilePath("/work/repo", "src/index.vue")).toBe(
      "/work/repo/src/index.vue",
    );
    expect(qualifyWorkspaceFilePath(undefined, "src/index.vue")).toBe("src/index.vue");
  });
});

describe("resolveWorkspaceFileTarget", () => {
  const isolatedWorkspace: Pick<
    ThreadWorkspaceRevision,
    "bindings" | "primaryRootId" | "containerPath" | "resources"
  > = {
    containerPath: "/Users/liugang/.t3/worktrees/workspace-1",
    resources: [
      makeResource(
        "res-backend",
        "beidou-dcim",
        "/Users/liugang/.t3/worktrees/workspace-1/beidou-dcim",
      ),
      makeResource(
        "res-frontend",
        "power-dcim-static",
        "/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static",
      ),
    ],
    bindings: [
      makeBinding(
        "root-backend",
        "beidou-dcim",
        "res-backend",
        "/Users/liugang/.t3/worktrees/workspace-1/beidou-dcim",
      ),
      makeBinding(
        "root-frontend",
        "power-dcim-static",
        "res-frontend",
        "/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static",
      ),
    ],
  };

  it("maps container-relative multi-repo paths to the owning repository checkout", () => {
    const target = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "power-dcim-static/src/views/monitor/cabinet/index.vue",
    });
    expect(target.matchedRepository).toBe(true);
    expect(target.repository?.id).toBe(ExecutionResourceId.make("res-frontend"));
    expect(target.cwd).toBe("/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static");
    expect(target.relativePath).toBe("src/views/monitor/cabinet/index.vue");

    const dotPrefixed = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "./power-dcim-static/src/views/monitor/cabinet/index.vue",
    });
    expect(dotPrefixed).toEqual(target);

    const repoFolder = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "power-dcim-static",
    });
    expect(repoFolder.matchedRepository).toBe(true);
    expect(repoFolder.repository?.id).toBe(ExecutionResourceId.make("res-frontend"));
    expect(repoFolder.cwd).toBe("/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static");
    expect(repoFolder.relativePath).toBeNull();
  });

  it("maps alias-prefixed paths in existing-mode multi-repo workspaces with empty neutral containers", () => {
    const existingWorkspace: Pick<
      ThreadWorkspaceRevision,
      "bindings" | "primaryRootId" | "containerPath" | "resources"
    > = {
      containerPath: "/Users/liugang/.t3/userdata/workspaces/sessions/session-1",
      resources: [
        makeResource("res-backend", "beidou-dcim", "/Users/liugang/code/beidou-dcim"),
        makeResource("res-frontend", "power-dcim-static", "/Users/liugang/code/power-dcim-static"),
      ],
      bindings: [
        makeBinding(
          "root-backend",
          "beidou-dcim",
          "res-backend",
          "/Users/liugang/code/beidou-dcim",
        ),
        makeBinding(
          "root-frontend",
          "power-dcim-static",
          "res-frontend",
          "/Users/liugang/code/power-dcim-static/apps/web",
          "apps/web",
        ),
      ],
    };

    const target = resolveWorkspaceFileTarget({
      workspace: existingWorkspace,
      workspaceRoot: existingWorkspace.containerPath ?? undefined,
      requestedPath: "power-dcim-static/src/views/monitor/cabinet/index.vue",
    });
    expect(target.matchedRepository).toBe(true);
    expect(target.repository?.id).toBe(ExecutionResourceId.make("res-frontend"));
    expect(target.cwd).toBe("/Users/liugang/code/power-dcim-static");
    expect(target.relativePath).toBe("apps/web/src/views/monitor/cabinet/index.vue");
    expect(
      resolveWorkspaceHostFilePath({
        workspace: existingWorkspace,
        workspaceRoot: existingWorkspace.containerPath ?? undefined,
        requestedPath: "power-dcim-static/src/views/monitor/cabinet/index.vue",
      }),
    ).toBe("/Users/liugang/code/power-dcim-static/apps/web/src/views/monitor/cabinet/index.vue");
  });

  it("preserves host paths, container-level files, and rejects parent traversal across repos", () => {
    const insideRepo = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath:
        "/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static/src/views/monitor/cabinet/index.vue",
    });
    expect(insideRepo.matchedRepository).toBe(true);
    expect(insideRepo.cwd).toBe("/Users/liugang/.t3/worktrees/workspace-1/power-dcim-static");
    expect(insideRepo.relativePath).toBe("src/views/monitor/cabinet/index.vue");

    const outsideRepo = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "/tmp/external-notes.md",
    });
    expect(outsideRepo.matchedRepository).toBe(false);
    expect(outsideRepo.relativePath).toBe("/tmp/external-notes.md");

    const containerFile = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "plan.md",
    });
    expect(containerFile.matchedRepository).toBe(false);
    expect(containerFile.cwd).toBe("/Users/liugang/.t3/worktrees/workspace-1");
    expect(containerFile.relativePath).toBe("plan.md");

    const traversal = resolveWorkspaceFileTarget({
      workspace: isolatedWorkspace,
      workspaceRoot: isolatedWorkspace.containerPath ?? undefined,
      requestedPath: "power-dcim-static/../../beidou-dcim/secret.txt",
    });
    expect(traversal.matchedRepository).toBe(false);
    expect(traversal.cwd).toBe("/Users/liugang/.t3/worktrees/workspace-1");
  });

  it("matches Windows container-relative multi-repo paths case-insensitively", () => {
    const windowsWorkspace: Pick<
      ThreadWorkspaceRevision,
      "bindings" | "primaryRootId" | "containerPath" | "resources"
    > = {
      containerPath: "C:\\worktrees\\workspace-1",
      resources: [
        makeResource("res-a", "beidou-dcim", "C:\\worktrees\\workspace-1\\beidou-dcim"),
        makeResource("res-b", "power-dcim-static", "C:\\worktrees\\workspace-1\\power-dcim-static"),
      ],
      bindings: [
        makeBinding("root-a", "beidou-dcim", "res-a", "C:\\worktrees\\workspace-1\\beidou-dcim"),
        makeBinding(
          "root-b",
          "power-dcim-static",
          "res-b",
          "C:\\worktrees\\workspace-1\\power-dcim-static",
        ),
      ],
    };

    const target = resolveWorkspaceFileTarget({
      workspace: windowsWorkspace,
      workspaceRoot: "C:\\worktrees\\workspace-1",
      requestedPath: "Power-DCIM-Static/src/index.vue",
    });
    expect(target.matchedRepository).toBe(true);
    expect(target.repository?.id).toBe(ExecutionResourceId.make("res-b"));
    expect(target.cwd).toBe("C:\\worktrees\\workspace-1\\power-dcim-static");
    expect(target.relativePath).toBe("src/index.vue");
  });
});
