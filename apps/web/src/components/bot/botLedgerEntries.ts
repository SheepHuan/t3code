import {
  BOT_LEDGER_STALE_MS,
  partitionBotLedgerItems,
  type BotLedgerDelivery,
} from "@t3tools/client-runtime/bot-ledger";
import { parseBranchIssueUrl, type ProjectId, type WorkItemSummary } from "@t3tools/contracts";
import type { RequirementEntry, RequirementSource } from "@t3tools/client-runtime/work-item";

export type LedgerIssue = Extract<RequirementEntry, { kind: "issue" }>;
export type LedgerEntry =
  | { kind: "issue"; issue: LedgerIssue }
  | { kind: "delivery"; delivery: BotLedgerDelivery }
  | { kind: "task"; item: WorkItemSummary };
export const ledgerColumns = ["todo", "pending", "delivery", "closed"] as const;
export type LedgerColumn = (typeof ledgerColumns)[number];

function ledgerIssueKey(url: string) {
  const ref = parseBranchIssueUrl(url);
  return ref?.provider === "github" ? ref.url.toLowerCase() : (ref?.url ?? url);
}

export function ledgerRecord(entry: LedgerEntry) {
  return entry.kind === "issue"
    ? entry.issue
    : entry.kind === "task"
      ? entry.item
      : entry.delivery.item;
}

export function ledgerEntryKey(entry: LedgerEntry) {
  return entry.kind === "issue"
    ? entry.issue.key
    : entry.kind === "task"
      ? entry.item.id
      : entry.delivery.item.id;
}

export function buildLedgerColumns(input: {
  items: readonly WorkItemSummary[];
  issues: readonly RequirementEntry[];
  projectNames: ReadonlyMap<string, string>;
  source: RequirementSource;
  projectId: ProjectId | null;
  query: string;
  includeHistory: boolean;
  oldestFirst: boolean;
  assigned: boolean;
  nowMs: number;
}) {
  const { items, issues, nowMs, includeHistory, projectNames, source, projectId } = input;
  const query = input.query.trim().toLowerCase();
  const columns: Record<LedgerColumn, LedgerEntry[]> = {
    todo: [],
    pending: [],
    delivery: [],
    closed: [],
  };
  const seen = new Set<string>();
  const assigned = input.assigned
    ? new Set(
        issues.flatMap((issue) =>
          issue.kind === "issue" ? [ledgerIssueKey(issue.issue.url)] : [],
        ),
      )
    : null;
  const matches = (
    item: WorkItemSummary | LedgerIssue,
    provider: RequirementSource,
    id?: string,
  ) => {
    if (projectId && item.projectId !== projectId) return false;
    if (source !== "all" && source !== provider) return false;
    return (
      !query ||
      [
        item.title,
        "description" in item && item.description,
        projectNames.get(item.projectId),
        id && `#${id}`,
        item.issue?.url,
      ].some((value) => value && value.toLowerCase().includes(query))
    );
  };
  const visible = items.filter((item) => {
    if (item.issue) {
      const key = ledgerIssueKey(item.issue.url);
      if (seen.has(key) || (assigned && !assigned.has(key))) return false;
      seen.add(key);
    }
    return matches(item, item.issue?.provider ?? "local", item.issue?.id);
  });
  const partition = partitionBotLedgerItems(visible, { nowMs, includeHistory });
  let hidden = partition.hiddenHistoryCount;
  for (const item of partition.todos) columns.todo.push({ kind: "task", item });
  for (const delivery of partition.activeDeliveries)
    columns[
      delivery.item.canDeferDelivery && delivery.item.status === "todo" ? "pending" : "delivery"
    ].push({ kind: "delivery", delivery });
  for (const item of partition.closedItems) columns.closed.push({ kind: "task", item });
  for (const issue of issues) {
    if (
      issue.kind !== "issue" ||
      !matches(issue, issue.provider, issue.issue.displayKey ?? issue.issue.id)
    )
      continue;
    const key = ledgerIssueKey(issue.issue.url);
    if (seen.has(key)) continue;
    seen.add(key);
    const closed = issue.issue.stateInfo
      ? issue.issue.stateInfo.category === "closed"
      : issue.issue.stateCategory === "done";
    if (!includeHistory && Date.parse(issue.updatedAt) < nowMs - BOT_LEDGER_STALE_MS) {
      hidden++;
      continue;
    }
    columns[closed ? "closed" : "pending"].push({ kind: "issue", issue });
  }
  for (const list of Object.values(columns)) {
    list.sort((a, b) => ledgerRecord(b).updatedAt.localeCompare(ledgerRecord(a).updatedAt));
    if (input.oldestFirst) list.reverse();
  }
  return { columns, hidden };
}
