import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildTagScopeOptions,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId, SkillScope, TagId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { CheckIcon, SearchIcon, TagIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { cn } from "../../lib/utils";
import { projectIconSwatchClassName } from "../../projectIconColors";
import { useSkillActions } from "../../state/skills";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  pickPreferredSkillEnvironmentId,
  type WorkbenchSkillGroup,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";
import { useSkillsWorkbenchOverrides } from "./skillsWorkbenchOverrides";

function sameTagSet(left: ReadonlyArray<TagId>, right: ReadonlyArray<TagId>): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((value) => set.has(value));
}

function normalizedVariantTagScope(
  variant: WorkbenchSkillItem,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): SkillScope["tags"] {
  const tags = variant.definition.scope.value.tags;
  if (tags.mode === "all") return { mode: "all" };
  return { mode: "selected", ids: [...normalizeCanonicalTagIds(tags.ids, tagRegistry)] };
}

function tagScopesEqual(left: SkillScope["tags"], right: SkillScope["tags"]): boolean {
  if (left.mode !== right.mode) return false;
  if (left.mode === "all" || right.mode === "all") return true;
  return sameTagSet(left.ids, right.ids);
}

function moveListboxOptionFocus(event: KeyboardEvent<HTMLElement>): void {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not([disabled])'),
  );
  if (options.length === 0) return;
  const currentIndex = options.findIndex((element) => element === document.activeElement);
  let nextIndex = 0;
  if (event.key === "ArrowDown") {
    nextIndex = currentIndex >= 0 ? (currentIndex + 1) % options.length : 0;
  } else if (event.key === "ArrowUp") {
    nextIndex =
      currentIndex >= 0 ? (currentIndex - 1 + options.length) % options.length : options.length - 1;
  } else if (event.key === "End") {
    nextIndex = options.length - 1;
  }
  event.preventDefault();
  options[nextIndex]?.focus();
}

export function SkillTagQuickPicker({
  group,
  connectedEnvIds,
  writablePolicyEnvIds,
  tagRegistry,
}: {
  readonly group: WorkbenchSkillGroup;
  readonly connectedEnvIds: ReadonlyArray<EnvironmentId>;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;

  const writableTargets = group.variants
    .map((variant) => ({
      variant,
      environmentId: pickPreferredSkillEnvironmentId(variant, connectedEnvIds, {
        writableEnvironmentIds: writablePolicyEnvIds,
        definitionEnvironmentIds: variant.definitionEnvironmentIds,
      }),
    }))
    .filter(
      (
        entry,
      ): entry is {
        readonly variant: WorkbenchSkillGroup["variants"][number];
        readonly environmentId: EnvironmentId;
      } => entry.environmentId !== null && writablePolicyEnvIds.has(entry.environmentId),
    );
  const canEdit = writableTargets.length > 0;
  const skippedVariantCount = group.variants.length - writableTargets.length;

  const initialDraft = (() => {
    if (group.tagScopeSummary === "all") {
      return { mode: "all" as const, ids: [] as ReadonlyArray<TagId> };
    }
    if (group.tagScopeSummary === "selected") {
      return { mode: "selected" as const, ids: group.canonicalTagIds };
    }
    const seedTarget = writableTargets[0]?.variant ?? group.primary;
    const seedScope = normalizedVariantTagScope(seedTarget, tagRegistry);
    if (seedScope.mode === "all") {
      return { mode: "all" as const, ids: [] as ReadonlyArray<TagId> };
    }
    // Avoid pre-selecting environment-specific unknown/pending tag IDs when unifying mixed variants.
    return {
      mode: "selected" as const,
      ids: seedScope.ids.filter((id) => tagRegistry.activeTagsById.has(id)),
    };
  })();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draftMode, setDraftMode] = useState<"all" | "selected">(initialDraft.mode);
  const [draftTagIds, setDraftTagIds] = useState<ReadonlyArray<TagId>>(initialDraft.ids);
  const [succeededVariantKeys, setSucceededVariantKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [saving, setSaving] = useState(false);

  const normalizedDraftIds = normalizeCanonicalTagIds(draftTagIds, tagRegistry);
  const nextTagScope: SkillScope["tags"] =
    draftMode === "all" ? { mode: "all" } : { mode: "selected", ids: [...normalizedDraftIds] };
  const tagOptions = buildTagScopeOptions(tagRegistry, [
    ...group.canonicalTagIds,
    ...normalizedDraftIds,
  ]);
  const trimmedQuery = query.trim().toLowerCase();
  const visibleOptions =
    trimmedQuery.length === 0
      ? tagOptions
      : tagOptions.filter((option) => option.label.toLowerCase().includes(trimmedQuery));

  const pendingTargets = writableTargets.filter(
    (target) =>
      !succeededVariantKeys.has(target.variant.key) &&
      !tagScopesEqual(normalizedVariantTagScope(target.variant, tagRegistry), nextTagScope),
  );
  const isDirty = pendingTargets.length > 0;

  const handleOpenChange = (nextOpen: boolean) => {
    if (saving) return;
    setOpen(nextOpen);
    if (nextOpen) {
      setQuery("");
      setDraftMode(initialDraft.mode);
      setDraftTagIds(initialDraft.ids);
      setSucceededVariantKeys(new Set());
    }
  };

  const handleSelectAllTags = () => {
    setDraftMode("all");
    setDraftTagIds([]);
    setSucceededVariantKeys(new Set());
  };

  const handleToggleTag = (tagId: TagId) => {
    setSucceededVariantKeys(new Set());
    if (draftMode === "all") {
      setDraftMode("selected");
      setDraftTagIds([tagId]);
      return;
    }
    setDraftTagIds(
      normalizedDraftIds.includes(tagId)
        ? normalizedDraftIds.filter((id) => id !== tagId)
        : [...normalizedDraftIds, tagId],
    );
  };

  const handleSave = async () => {
    if (!canEdit || !isDirty || saving) return;

    setSaving(true);
    let succeededCount = 0;
    let failedCount = 0;
    let firstError: string | null = null;
    const nextSucceededKeys = new Set(succeededVariantKeys);

    for (const target of pendingTargets) {
      const currentScope = target.variant.definition.scope.value;
      const result = await actions.updatePolicyOrScope({
        environmentId: target.environmentId,
        input: {
          skillId: target.variant.skillId,
          scope: {
            environments: currentScope.environments,
            tags: nextTagScope,
          },
        },
      });
      if (result._tag === "Success") {
        succeededCount += 1;
        nextSucceededKeys.add(target.variant.key);
      } else {
        failedCount += 1;
        if (firstError === null) {
          firstError = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
        }
      }
    }
    setSaving(false);

    if (failedCount === 0) {
      setSucceededVariantKeys(new Set());
      if (skippedVariantCount > 0) {
        toastManager.add({
          type: "warning",
          title: gt`Tags updated for writable definitions`,
          description: gt`${plural(
            { count: skippedVariantCount },
            {
              one: part`${{ count: skippedVariantCount }} definition on a read-only or offline environment was skipped.`,
              other: part`${{ count: skippedVariantCount }} definitions on read-only or offline environments were skipped.`,
            },
          )}`,
        });
      } else {
        toastManager.add({ type: "success", title: gt`Tags updated` });
      }
      setOpen(false);
      return;
    }

    if (succeededCount > 0) {
      setSucceededVariantKeys(nextSucceededKeys);
      toastManager.add({
        type: "error",
        title: gt`Partially updated tags (${{ succeeded: succeededCount }} succeeded, ${{ failed: failedCount }} failed)`,
        description: firstError ?? undefined,
      });
      return;
    }

    toastManager.add({
      type: "error",
      title: gt`Could not update tags`,
      description: firstError ?? undefined,
    });
  };

  if (!canEdit) {
    return (
      <SharedTooltipTrigger
        side="bottom"
        label={gt`Full provider management access is required to change tags.`}
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-disabled="true"
            aria-label={gt`Edit effective tags`}
          >
            <TagIcon className="size-3.5" />
          </Button>
        }
      />
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button size="icon-xs" variant="ghost" aria-label={gt`Edit effective tags`}>
            <TagIcon className="size-3.5" />
          </Button>
        }
      />
      <PopoverPopup align="start" side="bottom" width="sm" padding="compact">
        <div className="flex flex-col gap-2">
          {tagOptions.length > 5 ? (
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                aria-label={gt`Search tags`}
                placeholder={gt`Search tags`}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </InputGroup>
          ) : null}

          <div
            role="listbox"
            aria-label={gt`Effective tags`}
            aria-multiselectable="true"
            onKeyDown={moveListboxOptionFocus}
            className="flex max-h-60 flex-col gap-0.5 overflow-y-auto"
          >
            <button
              type="button"
              role="option"
              aria-selected={draftMode === "all"}
              tabIndex={0}
              disabled={saving}
              onClick={handleSelectAllTags}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                draftMode === "all" && "bg-accent/70 font-medium text-foreground",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{gt`All tags`}</span>
              {draftMode === "all" ? (
                <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
              ) : null}
            </button>

            {tagOptions.length > 0 ? <Separator role="none" className="my-1" /> : null}

            {visibleOptions.length === 0 ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                {tagOptions.length === 0 ? gt`No tag groups created yet.` : gt`No matching tags.`}
              </p>
            ) : (
              visibleOptions.map((option) => {
                const selected = draftMode === "selected" && normalizedDraftIds.includes(option.id);
                const entity = tagRegistry.activeTagsById.get(option.id);
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    tabIndex={-1}
                    disabled={saving}
                    onClick={() => handleToggleTag(option.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                      selected && "bg-accent/70 font-medium text-foreground",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        entity ? projectIconSwatchClassName(entity.color) : "bg-muted-foreground",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {selected ? (
                      <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    ) : null}
                  </button>
                );
              })
            )}
          </div>

          {group.hasMixedTagScopes ? (
            <p className="text-xs text-muted-foreground">
              {gt`Definitions currently have different tag scopes. Saving applies your selection to all writable definitions.`}
            </p>
          ) : null}

          {skippedVariantCount > 0 ? (
            <p className="text-xs text-warning-foreground">
              {gt`${plural(
                { count: skippedVariantCount },
                {
                  one: part`${{ count: skippedVariantCount }} definition on a read-only or offline environment will not be updated.`,
                  other: part`${{ count: skippedVariantCount }} definitions on read-only or offline environments will not be updated.`,
                },
              )}`}
            </p>
          ) : null}

          {draftMode === "selected" && normalizedDraftIds.length === 0 ? (
            <p className="text-xs text-warning-foreground">
              {gt`No tag groups selected; this skill fails closed and will not activate in any session.`}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-1.5 border-t border-border pt-2">
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => handleOpenChange(false)}
            >
              {gt`Cancel`}
            </Button>
            <Button
              size="xs"
              variant="default"
              disabled={!isDirty || saving}
              onClick={() => void handleSave()}
            >
              {saving ? gt`Saving...` : gt`Save tags`}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
