import {
  EnvironmentId,
  ExecutionResourceId,
  RepositoryStoreId,
  WorkspaceRootId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }));
vi.mock(import("../state/entities"), () => ({ useQuietThreadShell: () => null }));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: () => ({ data: undefined }) as never,
}));
vi.mock(import("../state/projects"), () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) => input.path,
  } as never,
}));

import { getFileMetadataQueryAtom } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

it.each([
  ["report:42", "/workspace", "/workspace/report:42"],
  ["/workspace/report:42", undefined, "/workspace/report:42"],
])("stats the literal chip path %s in %s", (path, cwd, expected) => {
  expect(getFileMetadataQueryAtom(environmentId, path, cwd, null, true)).toBe(expected);
});

it("still strips line positions from terminal link references", () => {
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});

it("resolves alias-prefixed multi-repo paths to their real checkout in existing mode", () => {
  const backendId = ExecutionResourceId.make("res-backend");
  const frontendId = ExecutionResourceId.make("res-frontend");
  const workspace = {
    containerPath: "/state/workspaces/sessions/session-1",
    resources: [
      {
        id: backendId,
        storeId: RepositoryStoreId.make("store-backend"),
        name: "beidou-dcim",
        checkoutRoot: "/repos/beidou-dcim",
        identity: {
          checkoutRoot: "/repos/beidou-dcim",
          gitDir: "/repos/beidou-dcim/.git",
          commonDir: "/repos/beidou-dcim/.git",
          gitDirIdentity: "git-backend",
          commonDirIdentity: "common-backend",
        },
        ownership: "borrowed" as const,
        generation: 1,
      },
      {
        id: frontendId,
        storeId: RepositoryStoreId.make("store-frontend"),
        name: "power-dcim-static",
        checkoutRoot: "/repos/power-dcim-static",
        identity: {
          checkoutRoot: "/repos/power-dcim-static",
          gitDir: "/repos/power-dcim-static/.git",
          commonDir: "/repos/power-dcim-static/.git",
          gitDirIdentity: "git-frontend",
          commonDirIdentity: "common-frontend",
        },
        ownership: "borrowed" as const,
        generation: 1,
      },
    ],
    bindings: [
      {
        rootId: WorkspaceRootId.make("root-backend"),
        alias: "beidou-dcim",
        description: "",
        accessIntent: "write" as const,
        resourceId: backendId,
        relativeSubpath: "",
        sourcePathAtBind: "/repos/beidou-dcim",
        executionPath: "/repos/beidou-dcim",
        launchBaseRef: null,
        launchBaseCommit: null,
        launchBranch: null,
      },
      {
        rootId: WorkspaceRootId.make("root-frontend"),
        alias: "power-dcim-static",
        description: "",
        accessIntent: "write" as const,
        resourceId: frontendId,
        relativeSubpath: "",
        sourcePathAtBind: "/repos/power-dcim-static",
        executionPath: "/repos/power-dcim-static",
        launchBaseRef: null,
        launchBaseCommit: null,
        launchBranch: null,
      },
    ],
  };

  expect(
    getFileMetadataQueryAtom(
      environmentId,
      "power-dcim-static/src/views/monitor/cabinet/index.vue",
      "/state/workspaces/sessions/session-1",
      null,
      true,
      workspace,
    ),
  ).toBe("/repos/power-dcim-static/src/views/monitor/cabinet/index.vue");
});
