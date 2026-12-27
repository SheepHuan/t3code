import { useAtomValue } from "@effect/atom-react";
import { parseBotMemoryEntries } from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_KINDS,
  BOT_MEMORY_MAX_CHARS,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListResult,
  type BotMemoryScopeKind,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  PauseIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  LayersIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type FormEvent } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { resolveProjectRepositoryKey, useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const INITIAL_VISIBLE_MEMORIES = 5;

type ScopeFilter = "all" | BotMemoryScopeKind;

function isStructuredMemoryList(value: unknown): value is BotMemoryListResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { readonly items?: unknown }).items) &&
    "scopeCounts" in value
  );
}

function isMemoryConflictError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "BotMemoryError" &&
    "reason" in error &&
    error.reason === "conflict"
  );
}

function isBotMemoryKind(value: string | null): value is BotMemoryKind {
  return value !== null && (BOT_MEMORY_KINDS as readonly string[]).includes(value);
}

export function BotMemoryPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return <BotMemoryPanelContent key={environmentId} environmentId={environmentId} />;
}

function BotMemoryPanelContent({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const structuredQuery = useEnvironmentQuery(
    typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId,
          input: { includeInactive: true, limit: 100 },
        })
      : null,
  );
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.botMemoryUpdate.permissionAtom(environmentId));
  const canMutate = useAtomValue(
    (serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate).permissionAtom(
      environmentId,
    ),
  );
  const updateMemory = useAtomCommand(serverEnvironment.botMemoryUpdate, {
    reportFailure: false,
  });
  const mutateMemory = useAtomCommand(
    serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate,
    {
      reportFailure: false,
    },
  );
  const allProjects = useProjects();
  const tagRegistry = useMergedTagRegistry();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [adding, setAdding] = useState(false);
  const [quickEntry, setQuickEntry] = useState("");
  const [quickScopeValue, setQuickScopeValue] = useState("global:global");
  const [quickKind, setQuickKind] = useState<BotMemoryKind>("preference");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editorDraft, setEditorDraft] = useState("");
  const [baseRevision, setBaseRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [conflictBaseUpdatedAt, setConflictBaseUpdatedAt] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const structuredData = isStructuredMemoryList(structuredQuery.data) ? structuredQuery.data : null;
  const hasStructured = structuredData !== null && serverEnvironment.botMemoryMutate !== undefined;
  const embeddingStatus = structuredData?.embeddingStatus;
  const showEmbeddingStatus =
    hasStructured && embeddingStatus !== undefined && embeddingStatus.mode !== "off";

  const envProjects = Array.isArray(allProjects)
    ? allProjects.filter((project) => project.environmentId === environmentId && !project.isScratch)
    : [];
  const projectLabelByRepoKey = new Map<string, string>();
  const projectScopeOptions: Array<{ readonly value: string; readonly label: string }> = [];
  for (const project of envProjects) {
    const repoKey = resolveProjectRepositoryKey(project);
    if (repoKey === null || projectLabelByRepoKey.has(repoKey)) continue;
    projectLabelByRepoKey.set(repoKey, project.title);
    projectScopeOptions.push({ value: `repo:${repoKey}`, label: project.title });
  }

  const activeTags = Array.isArray(tagRegistry?.tags) ? tagRegistry.tags : [];
  const tagLabelById = new Map<string, string>();
  const tagScopeOptions: Array<{ readonly value: string; readonly label: string }> = [];
  for (const tag of activeTags) {
    tagLabelById.set(String(tag.id), tag.name);
    tagScopeOptions.push({ value: `tag:${String(tag.id)}`, label: tag.name });
  }

  const snapshot = memoryQuery.data;
  const loading =
    structuredData === null &&
    snapshot === null &&
    (structuredQuery.isPending || memoryQuery.isPending);
  const errorMessage =
    structuredData === null && snapshot === null
      ? (memoryQuery.error ?? structuredQuery.error)
      : null;

  const structuredItems = structuredData?.items ?? [];
  const filteredStructured =
    scopeFilter === "all"
      ? structuredItems
      : structuredItems.filter((item) => item.scopeKind === scopeFilter);
  const visibleStructured = expanded
    ? filteredStructured
    : filteredStructured.slice(0, INITIAL_VISIBLE_MEMORIES);
  const hiddenStructuredCount = filteredStructured.length - visibleStructured.length;

  const content = snapshot?.content ?? "";
  const legacyEntries = parseBotMemoryEntries(content);
  const entryCounts = new Map<string, number>();
  const keyedLegacyEntries = legacyEntries.map((text, offset) => {
    const seen = (entryCounts.get(text) ?? 0) + 1;
    entryCounts.set(text, seen);
    return { key: `${text}#${seen}`, number: offset + 1, text };
  });
  const visibleLegacy = expanded
    ? keyedLegacyEntries
    : keyedLegacyEntries.slice(0, INITIAL_VISIBLE_MEMORIES);
  const hiddenLegacyCount = keyedLegacyEntries.length - visibleLegacy.length;

  const formatScopeBadge = (item: Pick<BotMemoryItem, "scopeKind" | "scopeKey">) => {
    switch (item.scopeKind) {
      case "global":
        return gt({ context: "bot memory scope" })`Global`;
      case "env":
        return gt({ context: "bot memory scope" })`Local`;
      case "repo":
        return projectLabelByRepoKey.get(item.scopeKey) ?? item.scopeKey;
      case "tag":
        return tagLabelById.get(item.scopeKey) ?? item.scopeKey;
    }
  };

  const formatKindLabel = (kind: BotMemoryKind) => {
    switch (kind) {
      case "preference":
        return gt({ context: "bot memory kind" })`Preference`;
      case "fact":
        return gt({ context: "bot memory kind" })`Fact`;
      case "lesson":
        return gt({ context: "bot memory kind" })`Lesson`;
      case "episode":
        return gt({ context: "bot memory kind" })`Episode`;
    }
  };

  const selectedScopeLabel = () => {
    if (quickScopeValue === "global:global") return gt({ context: "bot memory scope" })`Global`;
    if (quickScopeValue === "env:local") return gt({ context: "bot memory scope" })`Local`;
    const projectMatch = projectScopeOptions.find((o) => o.value === quickScopeValue);
    if (projectMatch !== undefined) return projectMatch.label;
    const tagMatch = tagScopeOptions.find((o) => o.value === quickScopeValue);
    if (tagMatch !== undefined) return tagMatch.label;
    return gt({ context: "bot memory scope" })`Global`;
  };

  const openEditor = () => {
    if (snapshot === null) return;
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
    setDialogOpen(true);
  };

  const reloadLatestIntoEditor = () => {
    const staleAfterConflict =
      conflictBaseUpdatedAt !== null &&
      memoryQuery.dataUpdatedAt <= conflictBaseUpdatedAt &&
      snapshot?.revision === baseRevision;
    if (memoryQuery.error !== null || snapshot === null || staleAfterConflict) {
      memoryQuery.refresh();
      return;
    }
    setEditorDraft(snapshot.content);
    setBaseRevision(snapshot.revision);
    setConflict(false);
    setConflictBaseUpdatedAt(null);
  };

  const handleQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    const entry = quickEntry.trim();
    if (!canUpdate || saving || entry.length === 0) return;
    setSaving(true);
    if (hasStructured && canMutate) {
      const separator = quickScopeValue.indexOf(":");
      const scopeKind = (
        separator > 0 ? quickScopeValue.slice(0, separator) : "global"
      ) as BotMemoryScopeKind;
      const scopeKey = separator > 0 ? quickScopeValue.slice(separator + 1) : "global";
      const result = await mutateMemory({
        environmentId,
        input: {
          action: "create",
          scopeKind,
          scopeKey,
          kind: quickKind,
          summary: entry.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS),
          trust: "user_explicit",
        } as never,
      });
      setSaving(false);
      if (result._tag === "Success") {
        setQuickEntry("");
        setAdding(false);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save memory note`,
            description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
          }),
        );
      }
      return;
    }
    const result = await updateMemory({
      environmentId,
      input: { mode: "append", entry },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setQuickEntry("");
      setAdding(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save memory note`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleTogglePin = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const result = await mutateMemory({
      environmentId,
      input: { action: "update", id: item.id, pinned: !item.pinned } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleTogglePause = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const nextStatus = item.status === "paused" ? "active" : "paused";
    const result = await mutateMemory({
      environmentId,
      input: { action: "update", id: item.id, status: nextStatus } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleDeleteItem = async (item: BotMemoryItem) => {
    if (!canMutate || saving) return;
    const result = await mutateMemory({
      environmentId,
      input: { action: "delete", id: item.id } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleConsolidate = async () => {
    if (!canMutate || dreaming) return;
    setDreaming(true);
    const result = await mutateMemory({
      environmentId,
      input: { action: "dream", force: true } as never,
    });
    setDreaming(false);
    if (result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Memory consolidated`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not consolidate memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleReindex = async () => {
    if (!canMutate || reindexing) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      structuredQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not reindex memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handleSaveAll = async () => {
    if (!canUpdate || saving || conflict) return;
    setSaving(true);
    const result = await updateMemory({
      environmentId,
      input: {
        mode: "replace",
        content: editorDraft,
        ...(baseRevision !== null ? { expectedRevision: baseRevision } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setConflict(false);
      setConflictBaseUpdatedAt(null);
      setDialogOpen(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isMemoryConflictError(failure)) {
        setConflict(true);
        setConflictBaseUpdatedAt(memoryQuery.dataUpdatedAt);
        memoryQuery.refresh();
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot memory`,
          description: thrownErrorMessage(failure, m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const scopeFilters: ReadonlyArray<{
    readonly id: ScopeFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: gt({ context: "bot memory filter" })`All`, count: structuredItems.length },
    {
      id: "global",
      label: gt({ context: "bot memory scope" })`Global`,
      count: structuredData?.scopeCounts.global ?? 0,
    },
    {
      id: "repo",
      label: gt({ context: "bot memory scope" })`Project`,
      count: structuredData?.scopeCounts.repo ?? 0,
    },
    {
      id: "tag",
      label: gt({ context: "bot memory scope" })`Tag`,
      count: structuredData?.scopeCounts.tag ?? 0,
    },
    {
      id: "env",
      label: gt({ context: "bot memory scope" })`Local`,
      count: structuredData?.scopeCounts.env ?? 0,
    },
  ];

  return (
    <>
      <ThreadDetailsSection
        headingId="bot-details-memory-heading"
        title={gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
        data-bot-memory-panel
        actions={
          canUpdate ? (
            <div className="flex items-center gap-0.5">
              <SharedTooltipTrigger
                label={gt`Add memory note`}
                side="left"
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Add memory note`}
                    onClick={() => setAdding((value) => !value)}
                  >
                    <PlusIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  </ThreadDetailsControl>
                }
              />
              {hasStructured && canMutate && structuredItems.length > 0 ? (
                <SharedTooltipTrigger
                  label={gt`Consolidate memories`}
                  side="left"
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      disabled={dreaming}
                      aria-label={gt`Consolidate memories`}
                      onClick={() => void handleConsolidate()}
                    >
                      {dreaming ? (
                        <Spinner size="xs" />
                      ) : (
                        <LayersIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                      )}
                    </ThreadDetailsControl>
                  }
                />
              ) : null}
              <SharedTooltipTrigger
                label={gt`Edit MEMORY.md`}
                side="left"
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    disabled={snapshot === null}
                    aria-label={gt`Edit MEMORY.md`}
                    onClick={openEditor}
                  >
                    <PencilIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                  </ThreadDetailsControl>
                }
              />
            </div>
          ) : null
        }
      >
        <div className="flex flex-col gap-2 px-2.5 pb-0.5">
          {adding ? (
            <form onSubmit={(event) => void handleQuickAdd(event)} className="flex flex-col gap-2">
              <Input
                size="sm"
                value={quickEntry}
                disabled={saving}
                maxLength={hasStructured ? BOT_MEMORY_SUMMARY_MAX_CHARS : 500}
                placeholder={gt`Remember a preference, convention, or constraint…`}
                aria-label={gt`New memory note`}
                onChange={(event) => setQuickEntry(event.target.value)}
              />
              {hasStructured ? (
                <div className="grid grid-cols-2 gap-1.5">
                  <Select
                    value={quickScopeValue}
                    disabled={saving}
                    onValueChange={(value) => {
                      if (value !== null) setQuickScopeValue(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory scope`}>
                      <SelectValue>{selectedScopeLabel()}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="global:global">
                        {gt({ context: "bot memory scope" })`Global`}
                      </SelectItem>
                      <SelectItem value="env:local">
                        {gt({ context: "bot memory scope" })`Local`}
                      </SelectItem>
                      {projectScopeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                      {tagScopeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={quickKind}
                    disabled={saving}
                    onValueChange={(value) => {
                      if (isBotMemoryKind(value)) setQuickKind(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory kind`}>
                      <SelectValue>{formatKindLabel(quickKind)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {BOT_MEMORY_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {formatKindLabel(kind)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={saving}
                  onClick={() => {
                    setAdding(false);
                    setQuickEntry("");
                  }}
                >
                  {gt`Cancel`}
                </Button>
                <Button
                  type="submit"
                  size="xs"
                  variant="default"
                  disabled={saving || quickEntry.trim().length === 0}
                >
                  {saving ? <Spinner size="xs" /> : null}
                  {gt({ context: "verb, add a memory note" })`Add`}
                </Button>
              </div>
            </form>
          ) : null}

          {hasStructured && structuredItems.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-1"
              role="tablist"
              aria-label={gt`Filter memories by scope`}
            >
              {scopeFilters.map((filter) => {
                if (filter.id !== "all" && filter.count === 0 && scopeFilter !== filter.id) {
                  return null;
                }
                const active = scopeFilter === filter.id;
                return (
                  <button
                    key={filter.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setScopeFilter(filter.id)}
                    className={
                      active
                        ? "rounded-md bg-foreground/10 px-2 py-0.5 text-2xs font-medium text-foreground"
                        : "rounded-md px-2 py-0.5 text-2xs text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                    }
                  >
                    {filter.label}
                  </button>
                );
              })}
            </div>
          ) : null}

          {showEmbeddingStatus ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-2xs text-muted-foreground">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="tabular-nums">
                  {gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
                </span>
                {embeddingStatus.state === "downloading" ? (
                  <>
                    <span>·</span>
                    <span className="inline-flex items-center gap-1">
                      <Spinner size="xs" />
                      {gt`Downloading…`}
                    </span>
                  </>
                ) : embeddingStatus.state === "indexing" ? (
                  <>
                    <span>·</span>
                    <span className="inline-flex items-center gap-1">
                      <Spinner size="xs" />
                      {gt`Indexing…`}
                    </span>
                  </>
                ) : embeddingStatus.state === "ready" ? (
                  <>
                    <span>·</span>
                    <span>{gt`Ready`}</span>
                  </>
                ) : embeddingStatus.state === "idle" ? (
                  <>
                    <span>·</span>
                    <span>{gt`Idle`}</span>
                  </>
                ) : embeddingStatus.state === "error" ? (
                  <>
                    <span>·</span>
                    <span className="min-w-0 break-words text-destructive-foreground">
                      {embeddingStatus.lastError
                        ? gt`Error: ${{ error: embeddingStatus.lastError }}`
                        : gt`Error`}
                    </span>
                  </>
                ) : null}
              </div>
              <Button
                size="micro"
                variant="ghost-muted"
                disabled={
                  reindexing ||
                  !canMutate ||
                  embeddingStatus.state === "downloading" ||
                  embeddingStatus.state === "indexing"
                }
                onClick={() => void handleReindex()}
              >
                {reindexing ? <Spinner size="xs" /> : null}
                {gt`Reindex`}
              </Button>
            </div>
          ) : null}

          {loading ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner size="xs" />
              {gt`Loading memory…`}
            </p>
          ) : errorMessage !== null ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-words text-destructive-foreground">
                {errorMessage.trim() === "" ? gt`Could not load memory.` : errorMessage}
              </span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  memoryQuery.refresh();
                  structuredQuery.refresh();
                }}
              >
                {gt`Retry`}
              </Button>
            </div>
          ) : hasStructured ? (
            visibleStructured.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
                  {visibleStructured.map((item) => (
                    <li
                      key={item.id}
                      className="group flex items-start justify-between gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/4"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span
                          data-privacy="message"
                          className={
                            item.status === "paused"
                              ? "min-w-0 break-words text-muted-foreground line-through"
                              : "min-w-0 break-words"
                          }
                        >
                          {item.summary}
                        </span>
                        <span className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                          <span data-privacy="project">{formatScopeBadge(item)}</span>
                          <span>·</span>
                          <span>{formatKindLabel(item.kind)}</span>
                          {item.pinned ? (
                            <>
                              <span>·</span>
                              <span>{gt`Pinned`}</span>
                            </>
                          ) : null}
                          {item.status === "paused" ? (
                            <>
                              <span>·</span>
                              <span>{gt`Paused`}</span>
                            </>
                          ) : null}
                        </span>
                      </div>
                      {canMutate ? (
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                          <ThreadDetailsControl
                            size="icon-xs"
                            variant="ghost"
                            part="icon"
                            aria-label={item.pinned ? gt`Unpin memory` : gt`Pin memory`}
                            onClick={() => void handleTogglePin(item)}
                          >
                            {item.pinned ? (
                              <PinOffIcon className="size-3" aria-hidden strokeWidth={1.5} />
                            ) : (
                              <PinIcon className="size-3" aria-hidden strokeWidth={1.5} />
                            )}
                          </ThreadDetailsControl>
                          <ThreadDetailsControl
                            size="icon-xs"
                            variant="ghost"
                            part="icon"
                            aria-label={
                              item.status === "paused" ? gt`Resume memory` : gt`Pause memory`
                            }
                            onClick={() => void handleTogglePause(item)}
                          >
                            {item.status === "paused" ? (
                              <PlayIcon className="size-3" aria-hidden strokeWidth={1.5} />
                            ) : (
                              <PauseIcon className="size-3" aria-hidden strokeWidth={1.5} />
                            )}
                          </ThreadDetailsControl>
                          <ThreadDetailsControl
                            size="icon-xs"
                            variant="ghost"
                            part="icon"
                            aria-label={gt`Delete memory`}
                            onClick={() => void handleDeleteItem(item)}
                          >
                            <Trash2Icon className="size-3" aria-hidden strokeWidth={1.5} />
                          </ThreadDetailsControl>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {hiddenStructuredCount > 0 || expanded ? (
                  <div className="flex justify-start">
                    <Button
                      size="micro"
                      variant="ghost-muted"
                      onClick={() => setExpanded((value) => !value)}
                    >
                      {expanded ? gt`Show less` : gt`Show ${{ count: hiddenStructuredCount }} more`}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
            )
          ) : legacyEntries.length > 0 ? (
            <div className="flex flex-col gap-1">
              <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-foreground/85">
                {visibleLegacy.map((entry) => (
                  <li key={entry.key} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-1.5">
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {entry.number}
                    </span>
                    <span data-privacy="message" className="min-w-0 break-words">
                      {entry.text}
                    </span>
                  </li>
                ))}
              </ol>
              {hiddenLegacyCount > 0 || expanded ? (
                <div className="flex justify-start">
                  <Button
                    size="micro"
                    variant="ghost-muted"
                    onClick={() => setExpanded((value) => !value)}
                  >
                    {expanded ? gt`Show less` : gt`Show ${{ count: hiddenLegacyCount }} more`}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{gt`No memory notes yet.`}</p>
          )}
        </div>
      </ThreadDetailsSection>

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setConflict(false);
            setConflictBaseUpdatedAt(null);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Bot memory`}</DialogTitle>
            <DialogDescription>
              {gt`Persistent notes saved in MEMORY.md for Bot to recall across conversations.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              {conflict ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>
                      {gt`MEMORY.md changed while you were editing. Reload the latest version before saving.`}
                    </span>
                    {memoryQuery.error !== null ? (
                      <span className="text-destructive">{memoryQuery.error}</span>
                    ) : null}
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={saving || memoryQuery.isPending}
                    onClick={reloadLatestIntoEditor}
                  >
                    {memoryQuery.isPending ? <Spinner size="xs" /> : null}
                    {gt`Reload latest`}
                  </Button>
                </div>
              ) : null}
              <Textarea
                rows={12}
                value={editorDraft}
                disabled={saving}
                maxLength={BOT_MEMORY_MAX_CHARS}
                aria-label={gt`MEMORY.md contents`}
                onChange={(event) => setEditorDraft(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <span className="mr-auto text-2xs tabular-nums text-muted-foreground">
              {editorDraft.length}/{BOT_MEMORY_MAX_CHARS}
            </span>
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => {
                setConflict(false);
                setConflictBaseUpdatedAt(null);
                setDialogOpen(false);
              }}
            >
              {gt`Cancel`}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || conflict}
              onClick={() => void handleSaveAll()}
            >
              {saving ? <Spinner size="xs" /> : null}
              {gt`Save`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
