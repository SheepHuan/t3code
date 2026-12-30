import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createRequirementBoardAtoms,
  RequirementBoardKey,
} from "@t3tools/client-runtime/state/requirement-board";
import { mergeRequirementEntries, type RequirementSource } from "@t3tools/client-runtime/work-item";
import {
  parseBranchIssueUrl,
  type EnvironmentId,
  type ProjectId,
  type WorkItemSummary,
  type WorkItemListInput,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useState } from "react";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useDebouncedValue } from "../../state/queries";
import { issueEnvironment } from "../../state/issues";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { buildLedgerColumns } from "./botLedgerEntries";

const board = createRequirementBoardAtoms({
  trackers: issueEnvironment.list,
  issues: sourceControlEnvironment.issues,
  workItemsLive: serverEnvironment.workItemsLive,
});

const issuePages = Atom.family((key: RequirementBoardKey) =>
  Atom.make((get) => {
    const data = get(board(key));
    const entries = mergeRequirementEntries(data.issuePages, [], new Map(), { source: key.source });
    const urls = entries.flatMap((entry) =>
      entry.kind === "issue" ? [parseBranchIssueUrl(entry.issue.url)?.url ?? entry.issue.url] : [],
    );
    const linked = get(serverEnvironment.issueWorkItems(key.environmentId, urls));
    return { ...data, entries, linked };
  }),
);

export function useBotLedger(input: {
  environmentId: EnvironmentId;
  trackerSupported: boolean;
  nextCursor: WorkItemListInput["cursor"] | null;
  enabled: boolean;
  meituanEnabled: boolean;
  items: readonly WorkItemSummary[];
  projectNames: ReadonlyMap<string, string>;
  includeHistory: boolean;
  projectId: ProjectId | null;
  source: RequirementSource;
  query: string;
  assigned: boolean;
  oldestFirst: boolean;
}) {
  const registry = useContext(RegistryContext);
  const [nowMs] = useState(() => Date.now());
  const { environmentId, source, projectId, assigned, enabled } = input;
  const text = input.query.trim();
  const query = useDebouncedValue(text.startsWith("#") ? text.slice(1) : text, 300);
  const projectMatch =
    query &&
    [...input.projectNames.values()].some((name) =>
      name.toLowerCase().includes(query.toLowerCase()),
    );
  const remoteQuery = projectMatch || /^\d+$/.test(query) ? "" : query;
  const filterKey = JSON.stringify([environmentId, source, projectId, assigned, remoteQuery]);
  const initial = { filterKey, page: 1, cursors: [] as WorkItemListInput["cursor"][] };
  const [pages, setPages] = useState(initial);
  if (pages.filterKey !== filterKey) setPages(initial);
  const { page, cursors } = pages.filterKey === filterKey ? pages : initial;
  const data = useAtomValue(
    issuePages(
      new RequirementBoardKey({
        environmentId,
        source: enabled ? source : "local",
        projectId,
        query: remoteQuery,
        page,
        cursors,
        localSupported: enabled,
        archived: false,
        assignee: assigned ? "me" : "all",
        meituanEnabled: input.meituanEnabled,
        trackerSupported: input.trackerSupported,
      }),
    ),
  );
  const refresh = () => {
    for (const atom of data.atoms) registry.refresh(atom);
  };
  useLiveRefresh(
    () => {
      if (!data.isPending) refresh();
    },
    { enabled: enabled && source !== "local", key: `ledger:${filterKey}` },
  );
  // A tracked issue may be older than the first page of local work items.
  const items = new Map(input.items.map((item) => [item.id, item]));
  if (enabled) {
    for (const item of [...data.items, ...data.linked.values()])
      if (!items.has(item.id)) items.set(item.id, item);
  }
  const nextCursor = enabled && cursors.length ? data.nextCursor : input.nextCursor;
  const errors = enabled
    ? [...new Set([...data.errors, ...data.failures.map((f) => f.reason)])]
    : [];
  const result = buildLedgerColumns({
    ...input,
    nowMs,
    items: [...items.values()],
    issues: enabled ? data.entries : [],
    // Only filter issue-backed local items against tracker results when tracker queries answered cleanly.
    assigned: input.assigned && enabled && data.issuePages.length > 0 && errors.length === 0,
  });
  return {
    ...result,
    nowMs,
    refresh,
    isPending: enabled && data.isPending,
    errors,
    hasMore: enabled && (data.moreIssues || !!nextCursor),
    more: () =>
      setPages({
        filterKey,
        page: page + (data.moreIssues ? 1 : 0),
        cursors: nextCursor ? [...cursors, nextCursor] : cursors,
      }),
  };
}
