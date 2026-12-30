import { ArchiveRestoreIcon, Trash2Icon } from "lucide-react";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { useRef, useState, type ReactNode } from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  scopedProjectKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ThreadRepositoryPathInput } from "@t3tools/client-runtime/state/repository-scope-picker";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useEnvironmentScope } from "../../state/session";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { RelativeTime } from "../RelativeTime";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectLabel } from "../ProjectLabel";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const ARCHIVED_PAGE_SIZE = 50;

type ArchivedAction = "unarchive" | "delete";

interface ArchivedThreadRowData {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly workspace?: ThreadRepositoryPathInput["workspace"];
  readonly workspaceConfiguration?: ThreadRepositoryPathInput["workspaceConfiguration"];
  readonly title: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly sortAtMs: number;
  readonly project: EnvironmentProject | null;
  readonly target: ScopedThreadRef;
}

export interface SidebarArchivedShelfInput {
  readonly enabled: boolean;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly matchesProjectScope?:
    | ((thread: ThreadRepositoryPathInput) => boolean)
    | null
    | undefined;
  readonly hasEnvironmentFilter: boolean;
  readonly query: string;
  readonly onClearFilters: () => void;
  readonly onOpenThread: (target: ScopedThreadRef) => void;
  readonly routeThreadKey: string | null;
}

function buildArchivedRows(
  snapshots: ReturnType<typeof useArchivedThreadSnapshots>["snapshots"],
  projectKeys: ReadonlySet<string> | null,
  matchesProjectScope: ((thread: ThreadRepositoryPathInput) => boolean) | null | undefined,
  query: string,
): ArchivedThreadRowData[] {
  const projectsByKey = new Map<string, EnvironmentProject>();
  for (const { environmentId, snapshot } of snapshots) {
    for (const project of snapshot.projects) {
      projectsByKey.set(`${environmentId}:${project.id}`, { ...project, environmentId });
    }
  }

  const normalizedQuery = query.trim().toLocaleLowerCase();
  return snapshots
    .flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => ({
        environmentId,
        id: thread.id,
        projectId: thread.projectId,
        workspace: thread.workspace,
        workspaceConfiguration: thread.workspaceConfiguration,
        title: thread.title,
        archivedAt: thread.archivedAt === null ? null : DateTime.formatIso(thread.archivedAt),
        createdAt: DateTime.formatIso(thread.createdAt),
        sortAtMs: DateTime.toEpochMillis(thread.archivedAt ?? thread.createdAt),
        project: projectsByKey.get(`${environmentId}:${thread.projectId}`) ?? null,
        target: scopeThreadRef(environmentId, thread.id),
      })),
    )
    .filter(
      (row) =>
        (matchesProjectScope != null
          ? matchesProjectScope(row)
          : projectKeys === null ||
            projectKeys.has(
              scopedProjectKey({
                environmentId: row.environmentId,
                projectId: row.projectId,
              }),
            )) &&
        (normalizedQuery.length === 0 ||
          row.title.toLocaleLowerCase().includes(normalizedQuery) ||
          (row.project?.title.toLocaleLowerCase().includes(normalizedQuery) ?? false)),
    )
    .sort((left, right) => right.sortAtMs - left.sortAtMs || left.id.localeCompare(right.id));
}

export interface SidebarArchivedSearchItemsProps {
  readonly rows: ReadonlyArray<ArchivedThreadRowData>;
  readonly count: number;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly hasMultipleEnvironments: boolean;
  readonly routeThreadKey: string | null;
  readonly onRetry: () => void;
}

function scrollArchivedSearchOptionIntoView(element: HTMLLIElement | null) {
  element?.scrollIntoView({ block: "nearest" });
}

function useArchivedRowActions(
  onRetry: () => void,
  onOpenThread: (target: ScopedThreadRef) => void,
) {
  const t = useUiTranslation();
  const m = useMessages();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const pendingRef = useRef(new Set<string>());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const runAction = async (action: ArchivedAction, row: ArchivedThreadRowData) => {
    const key = scopedThreadKey(row.target);
    const pending = pendingRef.current;
    if (pending.has(key)) return;
    pending.add(key);
    setPendingKeys(new Set(pending));
    const settled = await settlePromise(async () => {
      return action === "unarchive"
        ? await unarchiveThread(row.target)
        : await confirmAndDeleteThread(row.target, row.title);
    });
    pending.delete(key);
    setPendingKeys(new Set(pending));
    const result = settled._tag === "Failure" ? settled : settled.value;
    if (result._tag === "Success") {
      onRetry();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: t(action === "unarchive" ? "Failed to unarchive thread" : "Failed to delete thread"),
      description:
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : t("An error occurred."),
    });
  };

  const openContextMenu = async (
    row: ArchivedThreadRowData,
    position: { x: number; y: number },
    source: ReturnType<typeof contextMenuSourceOf>,
    canOperate: boolean,
  ) => {
    if (pendingRef.current.has(scopedThreadKey(row.target))) return;
    const items: ContextMenuItem<ArchivedAction | "open">[] = [
      { id: "open", label: t("Open") },
      ...(canOperate
        ? [
            { id: "unarchive" as const, label: t("Unarchive") },
            { id: "delete" as const, label: t("Delete"), destructive: true },
          ]
        : []),
    ];
    const result = await settlePromise(async () => {
      const clicked = await readLocalApi()?.contextMenu.show(items, position, source);
      if (clicked === "open") onOpenThread(row.target);
      else if (clicked === "unarchive" || clicked === "delete") await runAction(clicked, row);
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: t("Archived thread action failed"),
        description:
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : t("An error occurred."),
      });
    }
  };

  return { pendingKeys, runAction, openContextMenu };
}

/**
 * Inline collapsible bottom shelf for archived threads. Passes no environment ids while disabled
 * so the regular thread list never requests archived snapshots until opted in via filter.
 */
export function useSidebarArchivedShelf(input: SidebarArchivedShelfInput): {
  readonly count: number | undefined;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly searchTargets: ReadonlyArray<ScopedThreadRef>;
  readonly searchItemsProps: SidebarArchivedSearchItemsProps;
  readonly searchStatus: ReactNode;
  readonly content: ReactNode;
} {
  const t = useUiTranslation();
  const { snapshots, error, isLoading, refresh } = useArchivedThreadSnapshots(
    input.enabled ? input.environmentIds : [],
  );

  const rows = buildArchivedRows(
    snapshots,
    input.projectKeys,
    input.matchesProjectScope,
    input.query,
  );
  const hasMultipleEnvironments = new Set(rows.map((row) => row.environmentId)).size > 1;
  const count = input.enabled && error === null && !isLoading ? rows.length : undefined;
  const searchRows =
    input.enabled && error === null && !isLoading ? rows.slice(0, ARCHIVED_PAGE_SIZE) : [];
  const searchStatus = !input.enabled ? null : error !== null ? (
    <div className="flex flex-col items-start gap-1 px-2 py-3">
      <p role="alert" className="text-xs text-sidebar-muted-foreground">
        {t("Could not load archived threads")}
      </p>
      <Button variant="ghost" size="sm" onClick={refresh}>
        {t("Retry")}
      </Button>
    </div>
  ) : isLoading && rows.length === 0 ? (
    <p
      role="status"
      className="flex items-center gap-2 px-2 py-3 text-xs text-sidebar-muted-foreground"
    >
      <Spinner size="sm" tone="muted" />
      {t("Loading archived threads")}
    </p>
  ) : null;

  return {
    count,
    isLoading: input.enabled && isLoading,
    hasError: input.enabled && error !== null,
    searchTargets: searchRows.map((row) => row.target),
    searchItemsProps: {
      rows: searchRows,
      count: rows.length,
      environmentLabelById: input.environmentLabelById,
      hasMultipleEnvironments,
      routeThreadKey: input.routeThreadKey,
      onRetry: refresh,
    },
    searchStatus,
    content: input.enabled ? (
      <SidebarArchivedThreads
        rows={rows}
        environmentLabelById={input.environmentLabelById}
        environmentIds={input.environmentIds}
        projectKeys={input.projectKeys}
        hasEnvironmentFilter={input.hasEnvironmentFilter}
        query={input.query}
        hasMultipleEnvironments={hasMultipleEnvironments}
        routeThreadKey={input.routeThreadKey}
        isLoading={isLoading}
        error={error}
        onRetry={refresh}
        onOpenThread={input.onOpenThread}
        onClearFilters={input.onClearFilters}
      />
    ) : null,
  };
}

export function SidebarArchivedSearchItems({
  rows,
  count,
  environmentLabelById,
  hasMultipleEnvironments,
  routeThreadKey,
  onRetry,
  startIndex,
  activeResultIndex,
  isKeyboardHighlighted,
  scrollActiveResult,
  resultIdOf,
  onHighlightIndex,
  onSelectTarget,
}: SidebarArchivedSearchItemsProps & {
  readonly startIndex: number;
  readonly activeResultIndex: number;
  readonly isKeyboardHighlighted: boolean;
  readonly scrollActiveResult: boolean;
  readonly resultIdOf: (index: number) => string;
  readonly onHighlightIndex: (index: number) => void;
  readonly onSelectTarget: (target: ScopedThreadRef) => void;
}) {
  const t = useUiTranslation();
  const { pendingKeys, runAction, openContextMenu } = useArchivedRowActions(
    onRetry,
    onSelectTarget,
  );
  if (rows.length === 0) return null;

  return (
    <>
      <li
        role="presentation"
        data-testid="sidebar-archived-search-results"
        className={cn(
          "flex list-none items-center justify-between px-2 py-1 text-xs font-medium text-sidebar-muted-foreground",
          startIndex > 0 && "mt-2",
        )}
      >
        <span>{t("Archived")}</span>
        <span className="font-normal tabular-nums">{count}</span>
      </li>
      {rows.map((row, offset) => {
        const resultIndex = startIndex + offset;
        const isHighlighted = activeResultIndex === resultIndex;
        return (
          <ArchivedThreadRow
            key={scopedThreadKey(row.target)}
            row={row}
            environmentLabel={environmentLabelById.get(row.environmentId) ?? row.environmentId}
            showEnvironment={hasMultipleEnvironments}
            isActive={routeThreadKey === scopedThreadKey(row.target)}
            pending={pendingKeys.has(scopedThreadKey(row.target))}
            onOpen={onSelectTarget}
            onAction={(action) => void runAction(action, row)}
            onContextMenu={(position, source, canOperate) =>
              void openContextMenu(row, position, source, canOperate)
            }
            searchOption={{
              resultId: resultIdOf(resultIndex),
              isHighlighted,
              isKeyboardHighlighted: isHighlighted && isKeyboardHighlighted,
              scrollIntoView: isHighlighted && scrollActiveResult,
              onHighlight: () => onHighlightIndex(resultIndex),
            }}
          />
        );
      })}
    </>
  );
}

function SidebarArchivedThreads({
  rows,
  environmentLabelById,
  environmentIds,
  projectKeys,
  hasEnvironmentFilter,
  query,
  hasMultipleEnvironments,
  routeThreadKey,
  isLoading,
  error,
  onRetry,
  onOpenThread,
  onClearFilters,
}: {
  readonly rows: ReadonlyArray<ArchivedThreadRowData>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly hasEnvironmentFilter: boolean;
  readonly query: string;
  readonly hasMultipleEnvironments: boolean;
  readonly routeThreadKey: string | null;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpenThread: (target: ScopedThreadRef) => void;
  readonly onClearFilters: () => void;
}) {
  const t = useUiTranslation();
  const { pendingKeys, runAction, openContextMenu } = useArchivedRowActions(onRetry, onOpenThread);

  const resetKey = `${query}\u0000${[...environmentIds].sort().join("\u001f")}\u0000${
    projectKeys === null ? "" : [...projectKeys].sort().join("\u001f")
  }`;
  const [paging, setPaging] = useState({ key: resetKey, limit: ARCHIVED_PAGE_SIZE });
  const limit = paging.key === resetKey ? paging.limit : ARCHIVED_PAGE_SIZE;
  const pageRows = rows.slice(0, limit);
  const routeRowOutsidePage =
    routeThreadKey === null ||
    pageRows.some((row) => scopedThreadKey(row.target) === routeThreadKey)
      ? null
      : (rows.find((row) => scopedThreadKey(row.target) === routeThreadKey) ?? null);
  const visibleRows = routeRowOutsidePage ? [...pageRows, routeRowOutsidePage] : pageRows;
  const filtering = query.trim().length > 0 || projectKeys !== null || hasEnvironmentFilter;

  if (error !== null) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 py-3">
        <p role="alert" className="text-xs text-sidebar-muted-foreground">
          {t("Could not load archived threads")}
        </p>
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t("Retry")}
        </Button>
      </div>
    );
  }

  if (isLoading && rows.length === 0) {
    return (
      <div>
        <p
          role="status"
          className="flex items-center gap-2 px-2 py-3 text-xs text-sidebar-muted-foreground"
        >
          <Spinner size="sm" tone="muted" />
          {t("Loading archived threads")}
        </p>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
        <span>
          {filtering ? t("No archived threads match your filters") : t("No archived threads")}
        </span>
        {filtering ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            {t("Show all archived threads")}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <ul aria-label={t("Archived")} className="flex flex-col gap-px">
        {visibleRows.map((row) => (
          <ArchivedThreadRow
            key={scopedThreadKey(row.target)}
            row={row}
            environmentLabel={environmentLabelById.get(row.environmentId) ?? row.environmentId}
            showEnvironment={hasMultipleEnvironments}
            isActive={routeThreadKey === scopedThreadKey(row.target)}
            pending={pendingKeys.has(scopedThreadKey(row.target))}
            onOpen={onOpenThread}
            onAction={(action) => void runAction(action, row)}
            onContextMenu={(position, source, canOperate) =>
              void openContextMenu(row, position, source, canOperate)
            }
          />
        ))}
      </ul>
      {rows.length > limit ? (
        <Button
          variant="ghost"
          size="sm"
          className="mx-2 my-1"
          data-sidebar-row="archived:more"
          data-sidebar-parent="shelf:archived"
          onClick={() => setPaging({ key: resetKey, limit: limit + ARCHIVED_PAGE_SIZE })}
        >
          {t("Load more")}
        </Button>
      ) : null}
    </div>
  );
}

function ArchivedThreadRow({
  row,
  environmentLabel,
  showEnvironment,
  isActive,
  pending,
  onOpen,
  onAction,
  onContextMenu,
  searchOption,
}: {
  readonly row: ArchivedThreadRowData;
  readonly environmentLabel: string;
  readonly showEnvironment: boolean;
  readonly isActive: boolean;
  readonly pending: boolean;
  readonly onOpen: (target: ScopedThreadRef) => void;
  readonly onAction: (action: ArchivedAction) => void;
  readonly onContextMenu: (
    position: { x: number; y: number },
    source: ReturnType<typeof contextMenuSourceOf>,
    canOperate: boolean,
  ) => void;
  readonly searchOption?:
    | {
        readonly resultId: string;
        readonly isHighlighted: boolean;
        readonly isKeyboardHighlighted: boolean;
        readonly scrollIntoView: boolean;
        readonly onHighlight: () => void;
      }
    | undefined;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canOperate = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const archivedTooltip = formatChatTimestampTooltip(
    row.archivedAt ?? row.createdAt,
    timestampFormat,
    m,
  );
  const timestampTooltip =
    row.archivedAt !== null && archivedTooltip.length > 0
      ? `${t("Archived")}: ${archivedTooltip}`
      : archivedTooltip;

  return (
    <li
      ref={searchOption?.scrollIntoView ? scrollArchivedSearchOptionIntoView : undefined}
      role={searchOption ? "presentation" : undefined}
      className="group/sidebar-row relative list-none"
    >
      <button
        id={searchOption?.resultId}
        type="button"
        role={searchOption ? "option" : undefined}
        tabIndex={searchOption ? -1 : undefined}
        aria-selected={searchOption ? searchOption.isHighlighted : undefined}
        data-sidebar-row={searchOption ? undefined : `archived:${scopedThreadKey(row.target)}`}
        data-sidebar-parent={searchOption ? undefined : "shelf:archived"}
        aria-current={isActive ? "page" : undefined}
        aria-label={row.title}
        onMouseMove={searchOption?.onHighlight}
        onPointerDown={searchOption ? (event) => event.preventDefault() : undefined}
        onClick={() => onOpen(row.target)}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
            canOperate,
          );
        }}
        className={cn(
          "flex min-h-11 w-full cursor-pointer flex-col justify-center gap-0.5 rounded-md px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          canOperate &&
            "group-hover/sidebar-row:pe-16 group-focus-within/sidebar-row:pe-16 pointer-coarse:pe-16",
          isActive || searchOption?.isHighlighted
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          searchOption?.isKeyboardHighlighted && "ring-2 ring-inset ring-ring",
          searchOption?.isHighlighted &&
            "forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2",
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
            data-privacy="title"
          >
            {row.title}
          </span>
          <SharedTooltipTrigger
            label={timestampTooltip}
            side="bottom"
            render={
              <span
                className={cn(
                  "shrink-0 text-xs text-muted-foreground/55 tabular-nums transition-opacity",
                  canOperate &&
                    "group-hover/sidebar-row:opacity-0 group-focus-within/sidebar-row:opacity-0 pointer-coarse:hidden",
                )}
              />
            }
          >
            <RelativeTime timestamp={row.archivedAt ?? row.createdAt} />
          </SharedTooltipTrigger>
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {row.project !== null ? (
            <ProjectFavicon project={row.project} className="size-3.5 shrink-0" />
          ) : null}
          <span className="min-w-0 truncate">
            {row.project !== null ? (
              <ProjectLabel name={row.project.title} project={row.project} />
            ) : (
              t("No project")
            )}
          </span>
          {showEnvironment ? (
            <span className="shrink-0 truncate text-muted-foreground/55">· {environmentLabel}</span>
          ) : null}
        </span>
      </button>
      {canOperate ? (
        <span className="absolute inset-y-0 right-2 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/sidebar-row:opacity-100 pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            label={t("Unarchive")}
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={t("Unarchive {title}", { title: row.title })}
                disabled={pending}
                onClick={(event) => {
                  event.stopPropagation();
                  onAction("unarchive");
                }}
              />
            }
          >
            <ArchiveRestoreIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={t("Delete")}
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={t("Delete {title}", { title: row.title })}
                disabled={pending}
                onClick={(event) => {
                  event.stopPropagation();
                  onAction("delete");
                }}
              />
            }
          >
            <Trash2Icon />
          </SharedTooltipTrigger>
        </span>
      ) : null}
    </li>
  );
}
