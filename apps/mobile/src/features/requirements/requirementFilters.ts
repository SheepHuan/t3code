import {
  BOT_LEDGER_STALE_MS,
  partitionBotLedgerItems,
  type BotLedgerDelivery,
} from "@t3tools/client-runtime/bot-ledger";
import {
  deliveryStages,
  type RequirementEntry,
  type RequirementSource,
} from "@t3tools/client-runtime/work-item";
import {
  EnvironmentId,
  ProjectId,
  parseBranchIssueUrl,
  type DeliverySummary,
  type IssueProvider,
  type WorkItemSummary,
} from "@t3tools/contracts";

export interface RequirementProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface RequirementFilterState {
  readonly environmentId: EnvironmentId | null;
  readonly source: RequirementSource;
  readonly project: RequirementProjectRef | null;
  readonly assignee: string;
  readonly archived: boolean;
  readonly queryText: string;
}

export const DEFAULT_REQUIREMENT_FILTER_STATE: RequirementFilterState = {
  environmentId: null,
  source: "all",
  project: null,
  assignee: "me",
  archived: false,
  queryText: "",
};

export const REQUIREMENT_BOARD_STAGES = ["todo", "pending", "delivery", "closed"] as const;
export type RequirementBoardStage = (typeof REQUIREMENT_BOARD_STAGES)[number];

export type RequirementStageIssue = Extract<RequirementEntry, { readonly kind: "issue" }>;

export type RequirementStageEntry =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly item: WorkItemSummary;
    }
  | {
      readonly kind: "delivery";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly delivery: BotLedgerDelivery;
    }
  | {
      readonly kind: "issue";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly issue: RequirementStageIssue;
    };

export interface RequirementStageEnvironmentData {
  readonly environmentId: EnvironmentId;
  readonly items: readonly WorkItemSummary[];
  readonly issues: readonly RequirementEntry[];
}

export interface RequirementStageColumns {
  readonly columns: Record<RequirementBoardStage, RequirementStageEntry[]>;
  readonly hiddenHistoryCount: number;
}

export function requirementProjectKey(project: {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}): string {
  return `${project.environmentId}/${project.id}`;
}

export function isRequirementFilterCustomized(state: RequirementFilterState): boolean {
  return (
    state.environmentId !== null ||
    state.source !== "all" ||
    state.project !== null ||
    state.assignee !== "me" ||
    state.archived ||
    state.queryText.trim().length > 0
  );
}

export function findSelectedRequirementProject<
  Project extends { readonly environmentId: EnvironmentId; readonly id: ProjectId },
>(projects: ReadonlyArray<Project>, selected: RequirementProjectRef | null): Project | undefined {
  if (!selected) return undefined;
  return projects.find(
    (project) =>
      project.id === selected.projectId && project.environmentId === selected.environmentId,
  );
}

export function applyRequirementFilterSelection<
  Project extends { readonly environmentId: EnvironmentId; readonly id: ProjectId },
>(
  state: RequirementFilterState,
  selectionId: string,
  projects: ReadonlyArray<Project>,
): RequirementFilterState {
  if (selectionId.startsWith("env:")) {
    const next = selectionId.slice(4);
    return {
      ...state,
      environmentId: next ? EnvironmentId.make(next) : null,
      project: null,
    };
  }
  if (selectionId.startsWith("source:")) {
    return {
      ...state,
      source: selectionId.slice(7) as RequirementSource,
      assignee: "me",
    };
  }
  if (selectionId.startsWith("project:")) {
    const key = selectionId.slice(8);
    const project = projects.find((candidate) => requirementProjectKey(candidate) === key);
    return project
      ? {
          ...state,
          environmentId: project.environmentId,
          project: { environmentId: project.environmentId, projectId: project.id },
        }
      : { ...state, project: null };
  }
  if (selectionId.startsWith("assignee:")) {
    return { ...state, assignee: selectionId.slice(9) };
  }
  return state;
}

function normalizedIssueKey(environmentId: EnvironmentId, url: string): string {
  const ref = parseBranchIssueUrl(url);
  const canonical = ref?.provider === "github" ? ref.url.toLowerCase() : (ref?.url ?? url);
  return `${environmentId}:${canonical}`;
}

function requirementStageEntryUpdatedAt(entry: RequirementStageEntry): string {
  return entry.kind === "issue"
    ? entry.issue.updatedAt
    : entry.kind === "task"
      ? entry.item.updatedAt
      : entry.delivery.item.updatedAt;
}

/**
 * Splits a multiline personal todo into `title` (first non-empty line, capped at 300 chars without
 * splitting surrogate pairs) and `description` (remaining lines, or full text when the first line
 * exceeds the title cap), matching desktop's `BotLedgerView` personal todo creation.
 */
export function splitPersonalTodoInput(
  rawText: string,
  fallbackTitle: string,
): { readonly title: string; readonly description: string } {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) {
    return { title: fallbackTitle, description: "" };
  }
  const [firstLine = "", ...body] = normalized.split("\n");
  const trimmedFirstLine = firstLine.trim();
  const title = trimmedFirstLine.length > 0 ? trimmedFirstLine : fallbackTitle;
  const longTitle = title.length > 300;
  return {
    title: longTitle ? `${title.slice(0, 299).replace(/[\uD800-\uDBFF]$/u, "")}…` : title,
    description: longTitle ? normalized : body.join("\n"),
  };
}

/**
 * Computes a `[0, 1]` progress fraction for a delivery's slim monochrome progress bar based on
 * `deliveryStages` plus PR/service completion within active stages.
 */
export function deliveryProgressFraction(
  provider: IssueProvider,
  summary: DeliverySummary,
): number {
  if (summary.progress === "delivery_complete" && summary.synced && summary.error === null) {
    return 1;
  }
  const stages = deliveryStages(provider, summary).filter((stage) => stage.state !== "skipped");
  if (stages.length === 0) return 0;
  let score = 0;
  for (const stage of stages) {
    if (stage.state === "complete") {
      score += 1;
    } else if (stage.state === "active") {
      if (stage.key === "merge" && summary.requiredPullRequests > 0) {
        score +=
          0.25 + 0.75 * Math.min(1, summary.mergedPullRequests / summary.requiredPullRequests);
      } else if (stage.key === "release" && summary.changedServices > 0) {
        score += 0.25 + 0.75 * Math.min(1, summary.releasedServices / summary.changedServices);
      } else {
        score += 0.4;
      }
    }
  }
  return Math.max(0.08, Math.min(1, score / stages.length));
}

/**
 * Partitions multi-environment work items and tracker issues into the 4 desktop-parity board stages
 * (`todo`, `pending`, `delivery`, `closed`) using `partitionBotLedgerItems`.
 */
export function buildRequirementStageColumns(input: {
  readonly environments: ReadonlyArray<RequirementStageEnvironmentData>;
  readonly projectNames: ReadonlyMap<string, string>;
  readonly source: RequirementSource;
  readonly project: RequirementProjectRef | null;
  readonly query: string;
  readonly includeHistory: boolean;
  readonly nowMs: number;
}): RequirementStageColumns {
  const { environments, projectNames, source, project, includeHistory, nowMs } = input;
  const query = input.query.trim().toLowerCase();
  const columns: Record<RequirementBoardStage, RequirementStageEntry[]> = {
    todo: [],
    pending: [],
    delivery: [],
    closed: [],
  };
  let hiddenHistoryCount = 0;

  const matches = (
    environmentId: EnvironmentId,
    record: WorkItemSummary | RequirementStageIssue,
    provider: RequirementSource,
    displayId?: string,
  ): boolean => {
    if (
      project !== null &&
      (project.environmentId !== environmentId || record.projectId !== project.projectId)
    ) {
      return false;
    }
    if (source !== "all" && source !== provider) return false;
    if (query.length === 0) return true;
    const projectTitle = projectNames.get(`${environmentId}/${record.projectId}`);
    return [
      record.title,
      "description" in record ? record.description : undefined,
      projectTitle,
      displayId ? `#${displayId}` : undefined,
      displayId,
      record.issue?.url,
    ].some((value) => typeof value === "string" && value.toLowerCase().includes(query));
  };

  for (const env of environments) {
    const seenIssues = new Set<string>();
    const visibleItems = env.items.filter((item) => {
      if (item.issue !== undefined) {
        const key = normalizedIssueKey(env.environmentId, item.issue.url);
        if (seenIssues.has(key)) return false;
        seenIssues.add(key);
      }
      return matches(env.environmentId, item, item.issue?.provider ?? "local", item.issue?.id);
    });

    const partition = partitionBotLedgerItems(visibleItems, { nowMs, includeHistory });
    hiddenHistoryCount += partition.hiddenHistoryCount;

    for (const item of partition.todos) {
      columns.todo.push({
        kind: "task",
        key: `${env.environmentId}:task:${item.id}`,
        environmentId: env.environmentId,
        item,
      });
    }
    for (const delivery of partition.activeDeliveries) {
      const stage: RequirementBoardStage =
        delivery.item.canDeferDelivery && delivery.item.status === "todo" ? "pending" : "delivery";
      columns[stage].push({
        kind: "delivery",
        key: `${env.environmentId}:delivery:${delivery.item.id}`,
        environmentId: env.environmentId,
        delivery,
      });
    }
    for (const item of partition.closedItems) {
      columns.closed.push({
        kind: "task",
        key: `${env.environmentId}:closed:${item.id}`,
        environmentId: env.environmentId,
        item,
      });
    }

    for (const entry of env.issues) {
      if (
        entry.kind !== "issue" ||
        !matches(env.environmentId, entry, entry.provider, entry.issue.displayKey ?? entry.issue.id)
      ) {
        continue;
      }
      const issueKey = normalizedIssueKey(env.environmentId, entry.issue.url);
      if (seenIssues.has(issueKey)) continue;
      seenIssues.add(issueKey);
      const closed = entry.issue.stateInfo
        ? entry.issue.stateInfo.category === "closed"
        : entry.issue.stateCategory === "done";
      const parsedUpdated = Date.parse(entry.updatedAt);
      if (
        !includeHistory &&
        !Number.isNaN(parsedUpdated) &&
        parsedUpdated < nowMs - BOT_LEDGER_STALE_MS
      ) {
        hiddenHistoryCount += 1;
        continue;
      }
      columns[closed ? "closed" : "pending"].push({
        kind: "issue",
        key: `${env.environmentId}:issue:${entry.key}`,
        environmentId: env.environmentId,
        issue: entry,
      });
    }
  }

  for (const list of Object.values(columns)) {
    list.sort(
      (left, right) =>
        requirementStageEntryUpdatedAt(right).localeCompare(requirementStageEntryUpdatedAt(left)) ||
        left.key.localeCompare(right.key),
    );
  }

  return { columns, hiddenHistoryCount };
}
