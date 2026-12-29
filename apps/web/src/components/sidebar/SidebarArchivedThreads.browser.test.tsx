import "~/index.css";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { createThreadProjectScopeMatcher } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  EnvironmentId,
  ExecutionResourceId,
  ProjectId,
  RepositoryStoreId,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useEnvironmentScope } from "../../state/session";
import { SidebarProvider } from "../ui/sidebar";
import { useSidebarArchivedThreads } from "./SidebarArchivedThreads";

const { unarchiveThread, confirmAndDeleteThread } = vi.hoisted(() => ({
  unarchiveThread: vi.fn(),
  confirmAndDeleteThread: vi.fn(),
}));
vi.mock("../../lib/archivedThreadsState", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ unarchiveThread, confirmAndDeleteThread }),
}));

const environmentId = EnvironmentId.make("archive-test");
const projectId = ProjectId.make("selected-project");
const otherProjectId = ProjectId.make("other-project");

function project(id: ProjectId, title: string): OrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function archived(id: string, projectIdForThread = projectId): OrchestrationV2ThreadShell {
  return {
    ...makeThreadProjectionFixture().thread,
    id: ThreadId.make(id),
    projectId: projectIdForThread,
    title: id,
    archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
}

function Harness({
  query: initialQuery = "",
  projectKeys = null,
  matchesProjectScope = null,
  environmentScopeLabel = null,
  environmentScopeIsPrivacySensitive = false,
  onClearEnvironmentScope = vi.fn(),
  onOpenThread = vi.fn(),
}: {
  readonly query?: string;
  readonly projectKeys?: ReadonlySet<string> | null;
  readonly matchesProjectScope?: Parameters<
    typeof useSidebarArchivedThreads
  >[0]["matchesProjectScope"];
  readonly environmentScopeLabel?: string | null;
  readonly environmentScopeIsPrivacySensitive?: boolean;
  readonly onClearEnvironmentScope?: () => void;
  readonly onOpenThread?: (target: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [open, setOpen] = useState(true);
  const view = useSidebarArchivedThreads({
    environmentIds: [environmentId],
    environmentLabelById: new Map([[environmentId, "Local"]]),
    projectKeys,
    matchesProjectScope,
    scopedProjectNames: projectKeys === null ? "" : "Selected project",
    environmentScopeLabel,
    environmentScopeIsPrivacySensitive,
    query,
    onQueryChange: setQuery,
    onClearProjectScope: () => {},
    onClearEnvironmentScope,
    onExit: () => setOpen(false),
    onOpenThread,
    routeThreadKey: null,
  });
  return (
    <SidebarProvider>
      {open ? (
        <>
          {view.header}
          {view.content}
        </>
      ) : (
        <p>Regular threads</p>
      )}
    </SidebarProvider>
  );
}

function mockSnapshots(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [project(projectId, "Selected project")],
) {
  const refresh = vi.fn();
  vi.mocked(useArchivedThreadSnapshots).mockReturnValue({
    snapshots: [
      {
        environmentId,
        snapshot: { schemaVersion: 1, snapshotSequence: 1, projects, threads },
      },
    ],
    error: null,
    isLoading: false,
    refresh,
  });
  return refresh;
}

it("lists archived threads with their project and filters by title and project name", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  const onOpenThread = vi.fn();
  mockSnapshots(
    [archived("Release notes"), archived("Other topic"), archived("Misc", otherProjectId)],
    [project(projectId, "Selected project"), project(otherProjectId, "Elsewhere")],
  );
  await using screen = await render(<Harness onOpenThread={onOpenThread} />);

  await expect.element(screen.getByText("Release notes")).toBeVisible();
  await expect.element(screen.getByText("Other topic")).toBeVisible();
  await expect.element(screen.getByText("Selected project").first()).toBeVisible();

  await screen.getByRole("button", { name: "Release notes", exact: true }).click();
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    threadId: ThreadId.make("Release notes"),
  });

  await screen.getByRole("button", { name: "Search archived threads" }).click();
  const search = screen.getByRole("searchbox", { name: "Search archived threads" });
  await userEvent.fill(search, "release");
  await expect.element(screen.getByText("Release notes")).toBeVisible();
  await expect.element(screen.getByText("Other topic")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Misc")).not.toBeInTheDocument();

  await userEvent.fill(search, "elsewhere");
  await expect.element(screen.getByText("Misc")).toBeVisible();
  await expect.element(screen.getByText("Release notes")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Clear archived search" }).click();
  await expect.element(screen.getByText("Release notes")).toBeVisible();
});

it("scopes archived threads to the selected projects", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  mockSnapshots(
    [archived("In scope"), archived("Out of scope", otherProjectId)],
    [project(projectId, "Selected project"), project(otherProjectId, "Elsewhere")],
  );
  await using screen = await render(
    <Harness projectKeys={new Set([scopedProjectKey({ environmentId, projectId })])} />,
  );

  await expect.element(screen.getByText("In scope")).toBeVisible();
  await expect.element(screen.getByText("Out of scope")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Searching in Selected project")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Show all projects" })).toBeVisible();
});

it("restores and deletes archived threads, refreshing the snapshots", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  unarchiveThread.mockResolvedValue(AsyncResult.success(undefined));
  confirmAndDeleteThread.mockResolvedValue(AsyncResult.success(undefined));
  const refresh = mockSnapshots([archived("Release notes")]);
  await using screen = await render(<Harness />);

  await screen.getByRole("button", { name: "Unarchive Release notes" }).click();
  expect(unarchiveThread).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    threadId: ThreadId.make("Release notes"),
  });
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

  await screen.getByRole("button", { name: "Delete Release notes" }).click();
  expect(confirmAndDeleteThread).toHaveBeenCalledExactlyOnceWith(
    { environmentId, threadId: ThreadId.make("Release notes") },
    "Release notes",
  );
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
});

it("paginates archived threads in pages of fifty", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  mockSnapshots(Array.from({ length: 60 }, (_, index) => archived(`Archived ${index}`)));
  await using screen = await render(<Harness />);

  const list = screen.getByRole("list", { name: "Archived" });
  await expect.element(list).toBeVisible();
  expect(list.element().querySelectorAll("li")).toHaveLength(50);

  await screen.getByRole("button", { name: "Load more" }).click();
  await vi.waitFor(() => expect(list.element().querySelectorAll("li")).toHaveLength(60));
});

it("returns to the regular list from the back button", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  mockSnapshots([archived("Release notes")]);
  await using screen = await render(<Harness />);

  await screen.getByRole("button", { name: "Back to threads" }).click();
  await expect.element(screen.getByText("Regular threads")).toBeVisible();
});

it("does not show the empty state when loading archived threads fails", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  const refresh = vi.fn();
  vi.mocked(useArchivedThreadSnapshots).mockReturnValue({
    snapshots: [],
    error: "Failed to load",
    isLoading: false,
    refresh,
  });
  await using screen = await render(<Harness />);
  await expect.element(screen.getByText("Could not load archived threads")).toBeVisible();
  await expect.element(screen.getByText("No archived threads")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("offers a clear action when filters match no archived threads", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  mockSnapshots([archived("Release notes")]);
  await using screen = await render(<Harness query="missing" />);

  await expect.element(screen.getByText("No archived threads match your filters")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Show all archived threads" }))
    .toBeVisible();
});

it("shows the active environment scope in archived view and clears it from the empty state", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  mockSnapshots([]);
  const onClearEnvironmentScope = vi.fn();
  await using screen = await render(
    <Harness
      environmentScopeLabel="Studio"
      environmentScopeIsPrivacySensitive
      onClearEnvironmentScope={onClearEnvironmentScope}
    />,
  );

  const envBanner = screen.getByText("Environment: Studio");
  await expect.element(envBanner).toBeVisible();
  expect(envBanner.element().getAttribute("data-privacy")).toBe("project");
  await expect.element(screen.getByText("No archived threads match your filters")).toBeVisible();

  await screen.getByRole("button", { name: "Show all archived threads" }).click();
  expect(onClearEnvironmentScope).toHaveBeenCalledTimes(1);

  await screen.getByRole("button", { name: "Show all environments" }).click();
  expect(onClearEnvironmentScope).toHaveBeenCalledTimes(2);
});

it("matches archived multi-repo threads using workspace bindings ahead of workspaceConfiguration", async () => {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  const repoAId = ProjectId.make("repo-a");
  const repoBId = ProjectId.make("repo-b");
  const repoCId = ProjectId.make("repo-c");
  const containerId = ProjectId.make("multi-container");

  const repoA = project(repoAId, "Repo A");
  const repoB = project(repoBId, "Repo B");
  const repoC = project(repoCId, "Repo C");
  const rootAId = WorkspaceRootId.make("root-a");
  const rootBId = WorkspaceRootId.make("root-b");
  const rootCId = WorkspaceRootId.make("root-c");
  const resourceAId = ExecutionResourceId.make("resource-a");
  const resourceBId = ExecutionResourceId.make("resource-b");
  const storeAId = RepositoryStoreId.make("store-a");
  const storeBId = RepositoryStoreId.make("store-b");
  const container: OrchestrationProjectShell = {
    ...project(containerId, "Repo A + Repo C"),
    workspaceConfig: {
      version: 1,
      primaryRootId: rootAId,
      roots: [
        {
          id: rootAId,
          alias: "repo-a",
          sourcePath: repoA.workspaceRoot,
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: rootCId,
          alias: "repo-c",
          sourcePath: repoC.workspaceRoot,
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
      ],
    },
  };

  const historicalArchivedThread: OrchestrationV2ThreadShell = {
    ...archived("Historical A+B archived", containerId),
    workspace: {
      id: WorkspaceRevisionId.make("rev-historical"),
      projectId: containerId,
      sourceProjectVersion: 1,
      previousRevisionId: null,
      mode: "isolated",
      primaryRootId: rootAId,
      containerPath: "/tmp/ws-historical",
      createdAt: "2026-11-28T00:00:00.000Z",
      resources: [
        {
          id: resourceAId,
          storeId: storeAId,
          name: "repo-a",
          checkoutRoot: "/tmp/ws-historical/repo-a",
          ownership: "managed",
          generation: 1,
          identity: {
            checkoutRoot: "/tmp/ws-historical/repo-a",
            gitDir: "/tmp/ws-historical/repo-a/.git",
            commonDir: "/projects/repo-a/.git",
            gitDirIdentity: "git-a",
            commonDirIdentity: "common-a",
          },
        },
        {
          id: resourceBId,
          storeId: storeBId,
          name: "repo-b",
          checkoutRoot: "/tmp/ws-historical/repo-b",
          ownership: "managed",
          generation: 1,
          identity: {
            checkoutRoot: "/tmp/ws-historical/repo-b",
            gitDir: "/tmp/ws-historical/repo-b/.git",
            commonDir: "/projects/repo-b/.git",
            gitDirIdentity: "git-b",
            commonDirIdentity: "common-b",
          },
        },
      ],
      bindings: [
        {
          rootId: rootAId,
          alias: "repo-a",
          description: "",
          accessIntent: "write",
          resourceId: resourceAId,
          relativeSubpath: "",
          sourcePathAtBind: repoA.workspaceRoot,
          executionPath: "/tmp/ws-historical/repo-a",
          launchBaseRef: null,
          launchBaseCommit: null,
          launchBranch: null,
        },
        {
          rootId: rootBId,
          alias: "repo-b",
          description: "",
          accessIntent: "write",
          resourceId: resourceBId,
          relativeSubpath: "",
          sourcePathAtBind: repoB.workspaceRoot,
          executionPath: "/tmp/ws-historical/repo-b",
          launchBaseRef: null,
          launchBaseCommit: null,
          launchBranch: null,
        },
      ],
    },
    workspaceConfiguration: {
      version: 1,
      primaryRootId: rootAId,
      roots: [
        {
          id: rootAId,
          alias: "repo-a",
          sourcePath: repoA.workspaceRoot,
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
        {
          id: rootCId,
          alias: "repo-c",
          sourcePath: repoC.workspaceRoot,
          description: "",
          defaultSelected: true,
          accessIntent: "write",
        },
      ],
    },
  };

  const scopedProjects = [repoA, repoB, repoC, container].map((entry) => ({
    ...entry,
    environmentId,
  }));
  const matchRepoB = createThreadProjectScopeMatcher([{ ...repoB, environmentId }], scopedProjects);
  const matchRepoC = createThreadProjectScopeMatcher([{ ...repoC, environmentId }], scopedProjects);

  mockSnapshots([historicalArchivedThread], [repoA, repoB, repoC, container]);
  {
    await using screenB = await render(
      <Harness
        projectKeys={new Set([scopedProjectKey({ environmentId, projectId: repoBId })])}
        matchesProjectScope={matchRepoB}
      />,
    );
    await expect.element(screenB.getByText("Historical A+B archived")).toBeVisible();
  }
  {
    await using screenC = await render(
      <Harness
        projectKeys={new Set([scopedProjectKey({ environmentId, projectId: repoCId })])}
        matchesProjectScope={matchRepoC}
      />,
    );
    await expect.element(screenC.getByText("Historical A+B archived")).not.toBeInTheDocument();
  }
});
