import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildTagScopeOptions,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type {
  EnvironmentId,
  SkillInstallation,
  SkillPropagationPolicy,
  SkillScope,
  SkillUpdatePolicy,
  TagId,
} from "@t3tools/contracts";
import { skillPolicies, skillTargetGroups } from "@t3tools/shared/skillsUi";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { skillAtoms, useSkillActions } from "../../state/skills";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { isCliExportBlockedByTagScope, type WorkbenchSkillItem } from "./skillsWorkbench.logic";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

const ALLOW_PERMISSION_ATOM = Atom.make(true);
const NO_PERMISSION_ATOM = Atom.make(false);

function toggleIdInList<T extends string>(list: ReadonlyArray<T>, value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((value) => set.has(value));
}

function mergeEnvironmentChipOptions(
  connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>,
  extraIds: ReadonlyArray<EnvironmentId>,
  environmentLabels: ReadonlyMap<EnvironmentId, string> | undefined,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
}> {
  const options: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly offline: boolean;
  }> = [];
  const seen = new Set<EnvironmentId>();
  for (const env of connectedEnvironments) {
    seen.add(env.environmentId);
    options.push({ environmentId: env.environmentId, label: env.label, offline: !env.connected });
  }
  for (const envId of extraIds) {
    if (seen.has(envId)) continue;
    seen.add(envId);
    options.push({
      environmentId: envId,
      label: environmentLabels?.get(envId) ?? envId,
      offline: true,
    });
  }
  return options;
}

function propagationDraftEquals(
  saved: SkillPropagationPolicy,
  mode: SkillPropagationPolicy["mode"],
  selectedEnvIds: ReadonlyArray<EnvironmentId>,
  originEnvId: EnvironmentId | null,
): boolean {
  if (saved.mode !== mode) return false;
  if (saved.mode === "local-only") {
    return originEnvId === null || saved.originEnvironmentId === originEnvId;
  }
  if (saved.mode === "selected-environments") {
    return sameStringSet(saved.environmentIds, selectedEnvIds);
  }
  return true;
}

function scopeDraftEquals(
  saved: SkillScope,
  envMode: "all" | "selected",
  envIds: ReadonlyArray<EnvironmentId>,
  tagMode: "all" | "selected",
  tagIds: ReadonlyArray<TagId>,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): boolean {
  const envsEqual =
    saved.environments.mode === envMode &&
    (saved.environments.mode === "all" || sameStringSet(saved.environments.ids, envIds));
  const savedTagIds =
    saved.tags.mode === "selected" ? normalizeCanonicalTagIds(saved.tags.ids, tagRegistry) : [];
  const draftTagIds = tagMode === "selected" ? normalizeCanonicalTagIds(tagIds, tagRegistry) : [];
  const tagsEqual =
    saved.tags.mode === tagMode &&
    (saved.tags.mode === "all" || sameStringSet(savedTagIds, draftTagIds));
  return envsEqual && tagsEqual;
}

export function SkillScopePropagationEditor({
  item,
  connectedEnvironments,
  environmentLabels,
  tagRegistry,
  primaryActionEnvId,
  writablePolicyEnvIds,
  canUpdatePolicy,
}: {
  readonly item: WorkbenchSkillItem;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly primaryActionEnvId: EnvironmentId | null;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
  readonly canUpdatePolicy: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const t = useUiTranslation();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;

  const initialPropagation = item.definition.propagation.value;
  const initialScope = item.definition.scope.value;
  const initialPolicy = item.definition.meta.value.policy;
  const connectedEnvIdSet = new Set(
    connectedEnvironments.filter((env) => env.connected).map((env) => env.environmentId),
  );
  const isEligibleLocalOnlyOrigin = (envId: EnvironmentId): boolean =>
    connectedEnvIdSet.has(envId) &&
    writablePolicyEnvIds.has(envId) &&
    (item.definitionEnvironmentIds.has(envId) || item.installations.has(envId));
  const defaultLocalOnlyOriginEnvId =
    initialPropagation.mode === "local-only"
      ? initialPropagation.originEnvironmentId
      : primaryActionEnvId !== null && isEligibleLocalOnlyOrigin(primaryActionEnvId)
        ? primaryActionEnvId
        : (connectedEnvironments.find((env) => isEligibleLocalOnlyOrigin(env.environmentId))
            ?.environmentId ?? null);

  const [propagationMode, setPropagationMode] = useState<SkillPropagationPolicy["mode"]>(
    initialPropagation.mode,
  );
  const [propagationEnvIds, setPropagationEnvIds] = useState<ReadonlyArray<EnvironmentId>>(() =>
    initialPropagation.mode === "selected-environments"
      ? [...initialPropagation.environmentIds]
      : initialPropagation.mode === "local-only"
        ? [initialPropagation.originEnvironmentId]
        : connectedEnvironments.map((env) => env.environmentId),
  );
  const [localOnlyOriginEnvId, setLocalOnlyOriginEnvId] = useState<EnvironmentId | null>(
    defaultLocalOnlyOriginEnvId,
  );
  const [envScopeMode, setEnvScopeMode] = useState<"all" | "selected">(
    initialScope.environments.mode,
  );
  const [envScopeIds, setEnvScopeIds] = useState<ReadonlyArray<EnvironmentId>>(() =>
    initialScope.environments.mode === "selected" ? [...initialScope.environments.ids] : [],
  );
  const [tagScopeMode, setTagScopeMode] = useState<"all" | "selected">(initialScope.tags.mode);
  const [tagScopeIds, setTagScopeIds] = useState<ReadonlyArray<TagId>>(() =>
    initialScope.tags.mode === "selected"
      ? normalizeCanonicalTagIds(initialScope.tags.ids, tagRegistry)
      : [],
  );
  const [policy, setPolicy] = useState<SkillUpdatePolicy>(initialPolicy);
  const [saving, setSaving] = useState(false);

  const normalizedTagScopeIds = normalizeCanonicalTagIds(tagScopeIds, tagRegistry);
  const effectiveLocalOnlyOriginEnvId = localOnlyOriginEnvId ?? defaultLocalOnlyOriginEnvId;

  const propagationEnvOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...propagationEnvIds,
      ...(initialPropagation.mode === "selected-environments"
        ? initialPropagation.environmentIds
        : []),
    ],
    environmentLabels,
  );
  const localOnlyEnvOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...(effectiveLocalOnlyOriginEnvId !== null ? [effectiveLocalOnlyOriginEnvId] : []),
      ...(initialPropagation.mode === "selected-environments"
        ? initialPropagation.environmentIds
        : []),
      ...Array.from(item.definitionEnvironmentIds),
      ...Array.from(item.installations.keys()),
    ],
    environmentLabels,
  );
  const envScopeOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...envScopeIds,
      ...(initialScope.environments.mode === "selected" ? initialScope.environments.ids : []),
    ],
    environmentLabels,
  );
  const tagOptions = buildTagScopeOptions(tagRegistry, [
    ...normalizedTagScopeIds,
    ...(initialScope.tags.mode === "selected" ? initialScope.tags.ids : []),
  ]);

  const originEnvOption =
    effectiveLocalOnlyOriginEnvId !== null
      ? localOnlyEnvOptions.find((env) => env.environmentId === effectiveLocalOnlyOriginEnvId)
      : undefined;
  const originEnvName =
    originEnvOption !== undefined
      ? originEnvOption.offline
        ? gt`${{ environment: originEnvOption.label }} (offline)`
        : originEnvOption.label
      : effectiveLocalOnlyOriginEnvId !== null
        ? (environmentLabels?.get(effectiveLocalOnlyOriginEnvId) ?? effectiveLocalOnlyOriginEnvId)
        : null;

  const hasEmptySelectedPropagation =
    propagationMode === "selected-environments" && propagationEnvIds.length === 0;
  const saveEnvironmentId =
    propagationMode === "local-only"
      ? effectiveLocalOnlyOriginEnvId !== null &&
        isEligibleLocalOnlyOrigin(effectiveLocalOnlyOriginEnvId)
        ? effectiveLocalOnlyOriginEnvId
        : null
      : primaryActionEnvId;
  const hasInvalidLocalOnlyOrigin = propagationMode === "local-only" && saveEnvironmentId === null;

  const isDirty =
    !propagationDraftEquals(
      initialPropagation,
      propagationMode,
      propagationEnvIds,
      effectiveLocalOnlyOriginEnvId,
    ) ||
    !scopeDraftEquals(
      initialScope,
      envScopeMode,
      envScopeIds,
      tagScopeMode,
      normalizedTagScopeIds,
      tagRegistry,
    ) ||
    policy !== initialPolicy;

  const handleSave = async () => {
    if (saveEnvironmentId === null || !canUpdatePolicy || saving || hasEmptySelectedPropagation) {
      return;
    }
    const nextPropagation: SkillPropagationPolicy =
      propagationMode === "local-only"
        ? {
            mode: "local-only",
            originEnvironmentId: saveEnvironmentId,
          }
        : propagationMode === "selected-environments"
          ? {
              mode: "selected-environments",
              environmentIds: [...propagationEnvIds],
            }
          : { mode: "trusted-all" };
    const nextScope: SkillScope = {
      environments:
        envScopeMode === "all" ? { mode: "all" } : { mode: "selected", ids: [...envScopeIds] },
      tags:
        tagScopeMode === "all"
          ? { mode: "all" }
          : { mode: "selected", ids: [...normalizedTagScopeIds] },
    };

    setSaving(true);
    const result = await actions.updatePolicyOrScope({
      environmentId: saveEnvironmentId,
      input: {
        skillId: item.skillId,
        propagation: nextPropagation,
        scope: nextScope,
        policy,
      },
    });
    setSaving(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Scope updated`,
      });
      return;
    }
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not update skill scope`,
      description: detail ?? undefined,
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {gt`Propagation policy`}
        </h4>
        <div className="flex flex-wrap gap-2">
          {(
            [
              { value: "local-only", label: gt`Local only` },
              { value: "selected-environments", label: gt`Selected environments` },
              { value: "trusted-all", label: gt`All trusted` },
            ] as const
          ).map((option) => {
            const active = propagationMode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={!canUpdatePolicy || saving}
                onClick={() => setPropagationMode(option.value)}
                className={cn(
                  "cursor-pointer rounded-md border px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        {propagationMode === "selected-environments" ? (
          <div className="flex flex-col gap-2 pt-1">
            <div className="flex flex-wrap gap-2">
              {propagationEnvOptions.map((env) => {
                const selected = propagationEnvIds.includes(env.environmentId);
                return (
                  <button
                    key={env.environmentId}
                    type="button"
                    aria-pressed={selected}
                    disabled={!canUpdatePolicy || saving}
                    data-privacy="project"
                    onClick={() =>
                      setPropagationEnvIds((current) => toggleIdInList(current, env.environmentId))
                    }
                    className={cn(
                      "cursor-pointer rounded-md border px-3 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                      selected
                        ? "border-primary bg-primary/12 font-medium text-foreground"
                        : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                    )}
                  >
                    {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                  </button>
                );
              })}
            </div>
            {hasEmptySelectedPropagation ? (
              <p role="alert" className="text-xs text-warning-foreground">
                {gt`Select at least one environment for selected-environments propagation.`}
              </p>
            ) : null}
          </div>
        ) : null}
        {propagationMode === "local-only" ? (
          item.kind === "shared" && localOnlyEnvOptions.length > 1 ? (
            <div className="flex flex-col gap-2 pt-1">
              <span className="text-xs font-medium text-muted-foreground">
                {gt`Origin environment`}
              </span>
              <div
                role="radiogroup"
                aria-label={gt`Origin environment`}
                className="flex flex-wrap gap-2"
              >
                {localOnlyEnvOptions.map((env) => {
                  const selected = effectiveLocalOnlyOriginEnvId === env.environmentId;
                  const selectable = isEligibleLocalOnlyOrigin(env.environmentId);
                  return (
                    <button
                      key={env.environmentId}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={!canUpdatePolicy || saving || !selectable}
                      data-privacy="project"
                      onClick={() => setLocalOnlyOriginEnvId(env.environmentId)}
                      className={cn(
                        "cursor-pointer rounded-md border px-3 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                        selected
                          ? "border-primary bg-primary/12 font-medium text-foreground"
                          : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                      )}
                    >
                      {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                    </button>
                  );
                })}
              </div>
              {hasInvalidLocalOnlyOrigin ? (
                <p role="alert" className="text-xs text-warning-foreground">
                  {gt`Select an online environment with write access that already has this skill.`}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1 pt-1">
              {originEnvName !== null ? (
                <p data-privacy="project" className="text-xs text-muted-foreground">
                  {gt`Origin environment: ${{ environment: originEnvName }}`}
                </p>
              ) : null}
              {hasInvalidLocalOnlyOrigin ? (
                <p role="alert" className="text-xs text-warning-foreground">
                  {gt`Select an online environment with write access that already has this skill.`}
                </p>
              ) : item.kind === "shared" ? (
                <p className="text-xs text-muted-foreground">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </p>
              ) : null}
            </div>
          )
        ) : null}
      </section>

      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {gt`Environment scope`}
        </h4>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={envScopeMode === "all"}
            disabled={!canUpdatePolicy || saving}
            onClick={() => setEnvScopeMode("all")}
            className={cn(
              "cursor-pointer rounded-md border px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              envScopeMode === "all"
                ? "border-foreground bg-foreground text-background"
                : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {gt`All environments`}
          </button>
          {envScopeOptions.map((env) => {
            const selected = envScopeMode === "selected" && envScopeIds.includes(env.environmentId);
            return (
              <button
                key={env.environmentId}
                type="button"
                aria-pressed={selected}
                disabled={!canUpdatePolicy || saving}
                data-privacy="project"
                onClick={() => {
                  if (envScopeMode === "all") {
                    setEnvScopeMode("selected");
                    setEnvScopeIds([env.environmentId]);
                    return;
                  }
                  setEnvScopeIds((current) => toggleIdInList(current, env.environmentId));
                }}
                className={cn(
                  "cursor-pointer rounded-md border px-3 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  selected
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
              </button>
            );
          })}
        </div>
        {envScopeMode === "selected" && envScopeIds.length === 0 ? (
          <p className="text-xs text-warning-foreground">
            {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {gt`Tag group scope`}
        </h4>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={tagScopeMode === "all"}
            disabled={!canUpdatePolicy || saving}
            onClick={() => setTagScopeMode("all")}
            className={cn(
              "cursor-pointer rounded-md border px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              tagScopeMode === "all"
                ? "border-foreground bg-foreground text-background"
                : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {gt`All tags`}
          </button>
          {tagOptions.map((tag) => {
            const selected = tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
            return (
              <button
                key={tag.id}
                type="button"
                aria-pressed={selected}
                disabled={!canUpdatePolicy || saving}
                onClick={() => {
                  if (tagScopeMode === "all") {
                    setTagScopeMode("selected");
                    setTagScopeIds([tag.id]);
                    return;
                  }
                  setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                }}
                className={cn(
                  "cursor-pointer rounded-md border px-3 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  selected
                    ? "border-foreground bg-foreground text-background"
                    : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {tag.label}
              </button>
            );
          })}
        </div>
        {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
          <p className="text-xs text-warning-foreground">
            {gt`No tag groups selected; this skill fails closed and will not activate in any session.`}
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {gt`Update policy`}
        </h4>
        <div className="w-48">
          <Select
            value={policy === "manual" ? "pinned" : policy}
            disabled={!canUpdatePolicy || saving}
            onValueChange={(next) => {
              if (next === "automatic" || next === "notify" || next === "pinned") {
                setPolicy(next);
              }
            }}
          >
            <SelectTrigger aria-label={gt`Update policy`}>
              <SelectValue>{t(skillPolicies[policy])}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(["automatic", "notify", "pinned"] as const).map((option) => (
                <SelectItem key={option} value={option}>
                  {t(skillPolicies[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </section>

      <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
        {!canUpdatePolicy ? (
          <p className="text-xs text-muted-foreground">
            {gt`Full provider management access is required to change scope or propagation.`}
          </p>
        ) : (
          <span className="text-xs text-muted-foreground">
            {isDirty ? gt`Unsaved changes` : gt`Scope is up to date`}
          </span>
        )}
        <Button
          size="sm"
          variant="default"
          disabled={
            !canUpdatePolicy ||
            !isDirty ||
            saving ||
            saveEnvironmentId === null ||
            hasEmptySelectedPropagation
          }
          onClick={() => void handleSave()}
        >
          {saving ? gt`Saving...` : gt`Save scope`}
        </Button>
      </div>
    </div>
  );
}

export function SkillCliExportControls({
  item,
  environment,
  installation,
}: {
  readonly item: WorkbenchSkillItem;
  readonly environment: SkillWorkbenchEnvironment;
  readonly installation: SkillInstallation | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const [busyTargetId, setBusyTargetId] = useState<string | null>(null);

  const canSetCliExport = useAtomValue(
    overrides?.permissions?.canSetCliExport !== undefined
      ? overrides.permissions.canSetCliExport
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.setCliExport.permissionAtom(environment.environmentId),
  );

  const legacySnapshotQuery = useEnvironmentQuery(
    overrides?.legacySnapshots === undefined && environment.connected
      ? serverEnvironment.skills({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const legacySnapshot =
    overrides?.legacySnapshots !== undefined
      ? overrides.legacySnapshots.get(environment.environmentId)
      : legacySnapshotQuery.data;

  const tagScoped = isCliExportBlockedByTagScope(item.definition);
  const installedDigest = installation?.installedDigest ?? null;
  const cliExportDisabledByStatus =
    installation?.status === "not-in-scope" || installation?.status === "metadata-only";

  const exportTargets = (() => {
    const byTargetId = new Map<
      string,
      {
        readonly targetId: string;
        readonly label: string;
        readonly directory: string;
        readonly exported: boolean;
        readonly conflict: boolean;
      }
    >();
    const existingByDir = new Map(
      (installation?.cliExports ?? []).map((entry) => [entry.directory, entry] as const),
    );
    const existingById = new Map(
      (installation?.cliExports ?? []).map((entry) => [entry.targetId, entry] as const),
    );
    for (const group of skillTargetGroups(legacySnapshot?.targets ?? [])) {
      if (!group.enabled) continue;
      const primaryTarget = group.targets[0];
      if (!primaryTarget) continue;
      const existing = existingById.get(primaryTarget.id) ?? existingByDir.get(group.directory);
      const label = group.targets
        .map((target) => (target.id === "directory:shared" ? gt`Shared skills` : target.label))
        .join(" · ");
      byTargetId.set(primaryTarget.id, {
        targetId: primaryTarget.id,
        label,
        directory: group.directory,
        exported: existing?.status === "exported",
        conflict: existing?.status === "conflict",
      });
    }
    for (const entry of installation?.cliExports ?? []) {
      if (byTargetId.has(entry.targetId)) continue;
      byTargetId.set(entry.targetId, {
        targetId: entry.targetId,
        label: entry.targetId === "directory:shared" ? gt`Shared skills` : entry.targetId,
        directory: entry.directory,
        exported: entry.status === "exported",
        conflict: entry.status === "conflict",
      });
    }
    return Array.from(byTargetId.values());
  })();

  const handleToggle = async (targetId: string, enabled: boolean) => {
    if (
      tagScoped ||
      cliExportDisabledByStatus ||
      !canSetCliExport ||
      !environment.connected ||
      busyTargetId !== null
    ) {
      return;
    }
    setBusyTargetId(targetId);
    const result = await actions.setCliExport({
      environmentId: environment.environmentId,
      input: {
        skillId: item.skillId,
        targetId,
        enabled,
      },
    });
    setBusyTargetId(null);
    if (result._tag === "Failure") {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
      toastManager.add({
        type: "error",
        title: gt`Could not update CLI export`,
        description: detail ?? undefined,
      });
    }
  };

  const description = tagScoped
    ? gt`CLI export is disabled for tag-scoped skills because external CLIs cannot enforce tag group isolation.`
    : installation?.status === "not-in-scope"
      ? gt`CLI export is disabled because this skill is not in scope on this environment.`
      : installation?.status === "metadata-only"
        ? gt`CLI export is disabled because this environment holds metadata only without a materialized package.`
        : gt`Copy this skill to external terminal CLI directories while keeping T3 sessions deduplicated.`;

  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">{gt`Local CLI export`}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {tagScoped || (cliExportDisabledByStatus && exportTargets.length === 0) ? (
          <Switch
            aria-label={gt`CLI export disabled on ${{ environment: environment.label }}`}
            checked={false}
            disabled
          />
        ) : null}
      </div>

      {!tagScoped && exportTargets.length > 0 ? (
        <div className="flex flex-col gap-2 pt-1">
          {exportTargets.map((target) => (
            <div key={target.targetId} className="flex items-center justify-between gap-3 text-xs">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium text-foreground">{target.label}</span>
                  {target.conflict ? (
                    <Badge variant="warning" size="sm">
                      {gt`Conflict`}
                    </Badge>
                  ) : null}
                </div>
                <p className="truncate font-mono text-muted-foreground">{target.directory}</p>
              </div>
              <Switch
                aria-label={gt`Export to ${{ target: target.label }} on ${{ environment: environment.label }}`}
                checked={target.exported}
                disabled={
                  cliExportDisabledByStatus ||
                  !canSetCliExport ||
                  !environment.connected ||
                  installedDigest === null ||
                  busyTargetId !== null
                }
                onCheckedChange={(checked) => void handleToggle(target.targetId, checked)}
              />
            </div>
          ))}
        </div>
      ) : !tagScoped && !cliExportDisabledByStatus ? (
        <p className="text-xs text-muted-foreground">
          {gt`No local CLI export targets configured on this environment.`}
        </p>
      ) : null}
    </div>
  );
}
