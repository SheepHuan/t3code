import {
  EnvironmentId,
  ExecutionResourceId,
  RepositoryStoreId,
  RunId,
  ThreadId,
  TurnItemId,
  WorkspaceRootId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveMarkdownOpenInDiffTarget,
  resolveToolCallDiffTarget,
  selectThreadBranchBaseRef,
  selectThreadDiffPanelSelection,
  selectThreadGitRepositoryPath,
  useDiffPanelStore,
} from "./diffPanelStore";
import { createMemoryStorage } from "./lib/storage";

describe("diffPanelStore", () => {
  const previousTurnId = RunId.make("previous");
  const latestTurnId = RunId.make("latest");

  beforeEach(() => {
    useDiffPanelStore.setState({
      selectedRepositoryByThreadKey: {},
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
  });

  it("keeps each repository's diff scope and same-named file selection isolated and removes every scope with its thread", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const front = ExecutionResourceId.make("frontend");
    const back = ExecutionResourceId.make("backend");
    const store = useDiffPanelStore.getState();
    store.selectRepository(ref, front);
    store.selectBranchBaseRef(ref, "main");
    store.selectTurn(ref, RunId.make("front-turn"), "src/index.ts");
    store.selectRepository(ref, back);
    store.selectBranchBaseRef(ref, "develop");
    store.selectTurn(ref, RunId.make("back-turn"), "src/index.ts");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toMatchObject({
      turnId: "front-turn",
      filePath: "src/index.ts",
    });
    store.selectGitScope(ref, "branch");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, back)).toEqual({
      kind: "branch",
      baseRef: "develop",
    });
    store.selectRepository(ref, front);
    store.selectGitScope(ref, "branch");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "branch",
      baseRef: "main",
    });
    store.selectCommit(ref, "front-sha", { keepSelectionOnOpen: true });
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "commit",
      sha: "front-sha",
      baseRef: "main",
    });
    expect(selectThreadBranchBaseRef(useDiffPanelStore.getState(), ref, front)).toBe("main");
    const tool = { threadId: ref.threadId, itemId: TurnItemId.make("edit"), revision: "1" };
    store.selectToolCall(ref, tool);
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "tool-call",
      ...tool,
    });
    store.selectRepository(ref, back);
    expect(selectThreadBranchBaseRef(useDiffPanelStore.getState(), ref, back)).toBe("develop");
    expect(store.consumeKeepSelectionOnOpen(ref)).toBe(false);
    store.selectRepository(ref, front);
    expect(store.consumeKeepSelectionOnOpen(ref)).toBe(true);
    store.removeThread(ref);
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey).toEqual({});
    expect(useDiffPanelStore.getState().selectedRepositoryByThreadKey).toEqual({});
  });

  it("keeps a tool call selection independent of checkpoints and allows returning to Git changes", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "1",
    };
    const store = useDiffPanelStore.getState();
    store.selectToolCall(ref, target);
    store.reconcileTurnSelection(ref, []);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "tool-call",
      ...target,
    });
    store.selectGitScope(ref, "branch");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
  });

  it("persists only when reconciliation replaces a missing turn", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const store = useDiffPanelStore.getState();
    store.selectTurn(ref, previousTurnId, "src/app.ts");
    const { storage } = useDiffPanelStore.persist.getOptions();
    using persistWrite = vi.spyOn(storage!, "setItem");

    store.reconcileTurnSelection(ref, [latestTurnId, previousTurnId]);
    expect(persistWrite).not.toHaveBeenCalled();

    store.reconcileTurnSelection(ref, [latestTurnId]);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toMatchObject({
      kind: "turn",
      turnId: latestTurnId,
      filePath: "src/app.ts",
    });
    expect(persistWrite).toHaveBeenCalledOnce();
  });

  it("refreshes a live tool-call target when its source item completes", () => {
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "live",
    };
    const now = DateTime.makeUnsafe("2026-10-28T00:00:00Z");
    const row = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: target.threadId,
      sourceItemId: target.itemId,
      item: {
        id: target.itemId,
        threadId: target.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "file_change" as const,
        fileName: "a.ts",
      },
    };
    expect(resolveToolCallDiffTarget(target, [row])).toBe(target);
    const completed = {
      ...row,
      item: { ...row.item, status: "completed" as const, completedAt: now },
    };
    expect(resolveToolCallDiffTarget(target, [completed])).toEqual({
      ...target,
      revision: DateTime.formatIso(now),
    });
    expect(
      resolveToolCallDiffTarget(target, [{ ...completed, sourceThreadId: ThreadId.make("other") }]),
    ).toBe(target);
    expect(resolveToolCallDiffTarget(target, [])).toBe(target);
  });

  it("keeps a thread's Git repository until another checkout is chosen or the thread is removed", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") };
    const repository = (threadRef: typeof ref) =>
      selectThreadGitRepositoryPath(useDiffPanelStore.getState(), threadRef);
    const store = useDiffPanelStore.getState();
    store.selectGitRepository(ref, "/work/api");
    expect(repository(ref)).toBe("/work/api");
    expect(repository(other)).toBeNull();
    store.selectGitRepository(ref, null);
    expect(repository(ref)).toBeNull();

    store.selectCommit(ref, "abc123", { repositoryPath: "/work/web" });
    expect(repository(ref)).toBe("/work/web");
    store.selectCommit(ref, "def456", { repositoryPath: null });
    expect(repository(ref)).toBeNull();

    store.selectGitRepository(other, "/work/api");
    store.removeThread(other);
    expect(repository(other)).toBeNull();
  });

  it("keeps the picks another browser tab saved or removed after this tab loaded", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./diffPanelStore")).useDiffPanelStore;
    };
    const environmentId = EnvironmentId.make("env");
    const refA = { environmentId, threadId: ThreadId.make("thread-a") };
    const refB = { environmentId, threadId: ThreadId.make("thread-b") };
    const saved = async (ref: typeof refA) => {
      const state = (await openTab()).getState();
      return {
        selection: selectThreadDiffPanelSelection(state, ref),
        repository: selectThreadGitRepositoryPath(state, ref),
      };
    };
    try {
      const first = await openTab();
      const second = await openTab();
      first.getState().selectGitRepository(refA, "/work/web");
      first.getState().selectBranchBaseRef(refA, "release");
      first.getState().setDefaultScope("unstaged");
      second.getState().selectDefaultScope(refB);
      const release = { kind: "branch", baseRef: "release" };
      expect(await saved(refA)).toEqual({ selection: release, repository: "/work/web" });
      expect((await openTab()).getState().defaultScope).toBe("unstaged");

      // The first tab's repository does not have this commit. The second pick is no change here.
      second.getState().selectCommit(refA, "abc123", { repositoryPath: null });
      first.getState().selectGitScope(refA, "unstaged");
      second.getState().selectCommit(refA, "abc123", { repositoryPath: null });
      expect(await saved(refA)).toEqual({
        selection: { kind: "commit", sha: "abc123", baseRef: null },
        repository: null,
      });

      first.getState().selectGitRepository(refA, "/work/api");
      second.getState().setDefaultScope("branch");
      expect(await saved(refA)).toEqual({
        selection: { kind: "unstaged" },
        repository: "/work/api",
      });
      expect((await openTab()).getState().defaultScope).toBe("branch");

      first.getState().removeThread(refB);
      expect((await openTab()).getState().byThreadKey).not.toHaveProperty(scopedThreadKey(refB));
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("opens threads on the scope picked last and keeps a thread's base ref", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") };
    const selection = (threadRef: typeof ref) =>
      selectThreadDiffPanelSelection(useDiffPanelStore.getState(), threadRef);
    const store = useDiffPanelStore.getState();
    expect(selection(other)).toEqual({ kind: "branch", baseRef: null });

    store.selectBranchBaseRef(ref, "origin/dev");
    store.setDefaultScope("latest-turn");
    expect(selection(other)).toEqual({ kind: "latest-turn" });
    store.selectDefaultScope(ref);
    expect(selection(ref)).toEqual({ kind: "latest-turn" });

    store.setDefaultScope("unstaged");
    store.selectGitScope(other, "branch");
    expect(selection(other)).toEqual({ kind: "branch", baseRef: null });
    store.selectDefaultScope(other);
    expect(selection(other)).toEqual({ kind: "unstaged" });

    store.setDefaultScope("branch");
    store.selectDefaultScope(ref);
    expect(selection(ref)).toEqual({ kind: "branch", baseRef: "origin/dev" });
  });

  it("matches repo-prefixed and basename markdown links to the owning multi-repo diff target", () => {
    const backendId = ExecutionResourceId.make("res-backend");
    const frontendId = ExecutionResourceId.make("res-frontend");
    const containerPath = "/worktrees/workspace-1";
    const workspace = {
      containerPath,
      resources: [
        {
          id: backendId,
          storeId: RepositoryStoreId.make("store-backend"),
          name: "beidou-dcim",
          checkoutRoot: `${containerPath}/beidou-dcim`,
          identity: {
            checkoutRoot: `${containerPath}/beidou-dcim`,
            gitDir: `${containerPath}/beidou-dcim/.git`,
            commonDir: "/repos/beidou-dcim/.git",
            gitDirIdentity: "git-backend",
            commonDirIdentity: "common-backend",
          },
          ownership: "managed" as const,
          generation: 1,
        },
        {
          id: frontendId,
          storeId: RepositoryStoreId.make("store-frontend"),
          name: "power-dcim-static",
          checkoutRoot: `${containerPath}/power-dcim-static`,
          identity: {
            checkoutRoot: `${containerPath}/power-dcim-static`,
            gitDir: `${containerPath}/power-dcim-static/.git`,
            commonDir: "/repos/power-dcim-static/.git",
            gitDirIdentity: "git-frontend",
            commonDirIdentity: "common-frontend",
          },
          ownership: "managed" as const,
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
          executionPath: `${containerPath}/beidou-dcim`,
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
          executionPath: `${containerPath}/power-dcim-static`,
          launchBaseRef: null,
          launchBaseCommit: null,
          launchBranch: null,
        },
      ],
    };
    const summaries = [
      {
        runId: latestTurnId,
        files: [
          {
            path: "src/index.ts",
            resourceId: backendId,
            kind: "modified",
            additions: 1,
            deletions: 0,
          },
          {
            path: "src/views/monitor/cabinet/index.vue",
            resourceId: frontendId,
            kind: "modified",
            additions: 1,
            deletions: 0,
          },
        ],
      },
    ];

    expect(
      resolveMarkdownOpenInDiffTarget({
        summaries,
        workspace,
        workspaceRoot: containerPath,
        linkPath: "power-dcim-static/src/views/monitor/cabinet/index.vue",
      }),
    ).toEqual({
      summary: summaries[0],
      path: "src/views/monitor/cabinet/index.vue",
      resourceId: frontendId,
    });

    expect(
      resolveMarkdownOpenInDiffTarget({
        summaries,
        workspace,
        workspaceRoot: containerPath,
        linkPath: "index.vue",
      }),
    ).toEqual({
      summary: summaries[0],
      path: "src/views/monitor/cabinet/index.vue",
      resourceId: frontendId,
    });
  });
});
