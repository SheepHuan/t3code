import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  WorkItemId,
  type DeliverySummary,
  type WorkItemSummary,
} from "@t3tools/contracts";
import type { RequirementEntry } from "@t3tools/client-runtime/work-item";
import {
  DEFAULT_REQUIREMENT_FILTER_STATE,
  applyRequirementFilterSelection,
  buildRequirementStageColumns,
  deliveryProgressFraction,
  findSelectedRequirementProject,
  isRequirementFilterCustomized,
  splitPersonalTodoInput,
} from "./requirementFilters";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const sharedProjectId = ProjectId.make("repo-1");

const projects = [
  { environmentId: envA, id: sharedProjectId, title: "Alpha Repo" },
  { environmentId: envB, id: sharedProjectId, title: "Beta Repo" },
] as const;

const NOW_MS = Date.parse("2026-12-29T12:00:00.000Z");
const RECENT = IsoDateTime.make("2026-12-28T12:00:00.000Z");
const OLD = IsoDateTime.make("2026-10-01T12:00:00.000Z");

function makeWorkItem(
  overrides: Omit<Partial<WorkItemSummary>, "id"> & { id: string },
): WorkItemSummary {
  return {
    projectId: sharedProjectId,
    title: "Sample item",
    description: "",
    specRevision: 1,
    version: 1,
    status: "todo",
    priority: "P2",
    archived: false,
    createdAt: RECENT,
    updatedAt: RECENT,
    executionCount: 0,
    activeExecutionCount: 0,
    ...overrides,
    id: WorkItemId.make(overrides.id),
  };
}

function makeIssueEntry(input: {
  id: string;
  url: string;
  title: string;
  closed?: boolean;
  updatedAt?: string;
}): RequirementEntry {
  return {
    kind: "issue",
    key: input.url,
    title: input.title,
    projectId: sharedProjectId,
    priority: "",
    state: input.closed ? "closed" : "open",
    group: input.closed ? "done" : "todo",
    updatedAt: input.updatedAt ?? RECENT,
    summary: undefined,
    provider: "github",
    scope: "acme/app",
    host: "github.com",
    issue: {
      id: input.id,
      url: input.url,
      title: input.title,
      state: input.closed ? "closed" : "open",
      stateCategory: input.closed ? "done" : "todo",
      type: "issue",
      priority: "",
      updatedAt: input.updatedAt ?? RECENT,
      assignees: [],
    },
  };
}

describe("requirementFilters", () => {
  it("treats non-empty search text as an active filter and clears it on reset", () => {
    expect(isRequirementFilterCustomized(DEFAULT_REQUIREMENT_FILTER_STATE)).toBe(false);
    expect(
      isRequirementFilterCustomized({
        ...DEFAULT_REQUIREMENT_FILTER_STATE,
        queryText: "   ",
      }),
    ).toBe(false);
    expect(
      isRequirementFilterCustomized({
        ...DEFAULT_REQUIREMENT_FILTER_STATE,
        queryText: "login bug",
      }),
    ).toBe(true);
  });

  it("distinguishes projects with identical ProjectId across environments", () => {
    const selectedOnB = applyRequirementFilterSelection(
      DEFAULT_REQUIREMENT_FILTER_STATE,
      "project:env-b/repo-1",
      projects,
    );
    expect(selectedOnB.environmentId).toBe(envB);
    expect(selectedOnB.project).toEqual({
      environmentId: envB,
      projectId: sharedProjectId,
    });
    expect(findSelectedRequirementProject(projects, selectedOnB.project)?.title).toBe("Beta Repo");

    const clearedEnv = applyRequirementFilterSelection(selectedOnB, "env:", projects);
    expect(clearedEnv.environmentId).toBeNull();
    expect(clearedEnv.project).toBeNull();
  });

  it("resets assignee back to 'me' when switching requirement source", () => {
    const withCustomAssignee = {
      ...DEFAULT_REQUIREMENT_FILTER_STATE,
      assignee: "octocat",
    };
    const switched = applyRequirementFilterSelection(withCustomAssignee, "source:local", projects);
    expect(switched.source).toBe("local");
    expect(switched.assignee).toBe("me");
  });

  it("splits multiline personal todo input into title and preserved description", () => {
    expect(
      splitPersonalTodoInput("\n  Fix header menu\nLine two\n\nLine four  ", "Image todo"),
    ).toEqual({
      title: "Fix header menu",
      description: "Line two\n\nLine four",
    });
    expect(splitPersonalTodoInput("   \n  ", "Image todo")).toEqual({
      title: "Image todo",
      description: "",
    });
    const longLine = "a".repeat(320);
    const longResult = splitPersonalTodoInput(longLine, "Image todo");
    expect(longResult.title.length).toBe(300);
    expect(longResult.title.endsWith("…")).toBe(true);
    expect(longResult.description).toBe(longLine);
  });

  it("partitions work items and issues into the 4 stages and deduplicates tracked issues per environment", () => {
    const deliverySummary: DeliverySummary = {
      revision: 1,
      progress: "awaiting_merge",
      mergedPullRequests: 1,
      requiredPullRequests: 2,
      releasedServices: 0,
      changedServices: 0,
      synced: false,
      error: null,
    };
    const deferredDelivery = makeWorkItem({
      id: "wi-deferred",
      title: "Deferred delivery",
      status: "todo",
      canDeferDelivery: true,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "10",
        url: "https://github.com/acme/app/issues/10",
      },
      deliverySummary,
    });
    const activeDelivery = makeWorkItem({
      id: "wi-active",
      title: "Active delivery",
      status: "in_progress",
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "11",
        url: "https://github.com/acme/app/issues/11",
      },
      deliverySummary,
    });
    const todo = makeWorkItem({ id: "wi-todo", title: "Buy milk", status: "todo" });
    const doneTodo = makeWorkItem({ id: "wi-done", title: "Finished todo", status: "done" });
    const oldClosedTodo = makeWorkItem({
      id: "wi-old",
      title: "Old done todo",
      status: "done",
      updatedAt: OLD,
    });

    const result = buildRequirementStageColumns({
      environments: [
        {
          environmentId: envA,
          items: [todo, deferredDelivery, activeDelivery, doneTodo, oldClosedTodo],
          issues: [
            makeIssueEntry({
              id: "11",
              url: "https://github.com/acme/app/issues/11",
              title: "Duplicate of active delivery",
            }),
            makeIssueEntry({
              id: "12",
              url: "https://github.com/acme/app/issues/12",
              title: "Unstarted issue",
            }),
            makeIssueEntry({
              id: "13",
              url: "https://github.com/acme/app/issues/13",
              title: "Closed external issue",
              closed: true,
            }),
          ],
        },
      ],
      projectNames: new Map([[`${envA}/${sharedProjectId}`, "Alpha Repo"]]),
      source: "all",
      project: null,
      query: "",
      includeHistory: false,
      nowMs: NOW_MS,
    });

    expect(result.columns.todo.map((e) => e.key)).toEqual([`${envA}:task:wi-todo`]);
    expect(result.columns.pending.map((e) => e.kind)).toEqual(["delivery", "issue"]);
    expect(result.columns.delivery.map((e) => e.key)).toEqual([`${envA}:delivery:wi-active`]);
    expect(result.columns.closed).toHaveLength(2);
    expect(result.hiddenHistoryCount).toBe(1);
  });

  it("computes monotonic delivery progress fractions", () => {
    const confirmFraction = deliveryProgressFraction("github", {
      revision: 1,
      progress: "needs_confirmation",
      mergedPullRequests: 0,
      requiredPullRequests: 2,
      releasedServices: 0,
      changedServices: 0,
      synced: false,
      error: null,
    });
    const mergeFraction = deliveryProgressFraction("github", {
      revision: 1,
      progress: "awaiting_merge",
      mergedPullRequests: 1,
      requiredPullRequests: 2,
      releasedServices: 0,
      changedServices: 0,
      synced: false,
      error: null,
    });
    const doneFraction = deliveryProgressFraction("github", {
      revision: 1,
      progress: "delivery_complete",
      mergedPullRequests: 2,
      requiredPullRequests: 2,
      releasedServices: 0,
      changedServices: 0,
      synced: true,
      error: null,
    });
    expect(confirmFraction).toBeGreaterThan(0);
    expect(mergeFraction).toBeGreaterThan(confirmFraction);
    expect(doneFraction).toBe(1);
  });
});
