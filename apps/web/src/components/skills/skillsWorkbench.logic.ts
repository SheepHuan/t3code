import {
  normalizeCanonicalTagIds,
  type LocalOnlySkillEntry,
  type MergedSkillsRegistry,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  resolveCanonicalTagId,
  type EnvironmentId,
  type ProjectIconColor,
  type SkillDefinition,
  type SkillId,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillRelease,
  type SkillUpdatePolicy,
  type TagId,
} from "@t3tools/contracts";

export type WorkbenchSkillItem =
  | {
      readonly kind: "shared";
      readonly key: string;
      readonly skillId: SkillId;
      readonly originEnvironmentId: null;
      readonly definition: SkillDefinition;
      readonly definitionEnvironmentIds: ReadonlySet<EnvironmentId>;
      readonly installations: ReadonlyMap<EnvironmentId, SkillInstallation>;
      readonly latestRelease: SkillRelease | null;
    }
  | {
      readonly kind: "local-only";
      readonly key: string;
      readonly skillId: SkillId;
      readonly originEnvironmentId: EnvironmentId;
      readonly definition: SkillDefinition;
      readonly definitionEnvironmentIds: ReadonlySet<EnvironmentId>;
      readonly installations: ReadonlyMap<EnvironmentId, SkillInstallation>;
      readonly latestRelease: SkillRelease | null;
    };

export type WorkbenchSkillBadgeKind =
  | "version-conflict"
  | "local-modified"
  | "failed"
  | "pending-tags"
  | "waiting-transfer"
  | "downloading"
  | "update-available"
  | "local-only"
  | null;

export interface WorkbenchSkillStatusSummary {
  /** Null when every in-scope installation is healthy and the skill is shared (silent healthy state). */
  readonly badge: WorkbenchSkillBadgeKind;
  readonly needsAttention: boolean;
  readonly conflictCount: number;
  readonly localModifiedCount: number;
  readonly failedCount: number;
  readonly pendingTagsCount: number;
  readonly waitingTransferCount: number;
  readonly downloadingCount: number;
  readonly updateAvailableCount: number;
  readonly hasCliExport: boolean;
}

export interface WorkbenchSkillFilters {
  readonly search: string;
  readonly environmentId: EnvironmentId | null;
  readonly allowedEnvironmentIds?: ReadonlySet<EnvironmentId> | null | undefined;
  readonly tagId: TagId | null;
  readonly onlyAttention: boolean;
  readonly scopeKind?: "all" | "synced" | "local" | undefined;
}

export type WorkbenchSkillGroupBucket = "attention" | "synced" | "local";
export type WorkbenchSkillSort = "name" | "updated";

export interface WorkbenchSkillEnvironmentEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly item: WorkbenchSkillItem;
  readonly installation: SkillInstallation | undefined;
  readonly desiredDigest: string;
  readonly installedDigest: string | null;
  readonly hasCliExport: boolean;
}

export type WorkbenchSkillTagScopeSummary = "all" | "selected" | "mixed";
export type WorkbenchSkillPropagationSummary = SkillPropagationPolicy["mode"] | "mixed";
export type WorkbenchSkillPolicySummary = SkillUpdatePolicy | "mixed";

export interface WorkbenchSkillGroup {
  readonly key: string;
  readonly nameKey: string;
  readonly name: string;
  readonly description: string;
  readonly primary: WorkbenchSkillItem;
  readonly variants: ReadonlyArray<WorkbenchSkillItem>;
  readonly variantKeys: ReadonlySet<string>;
  readonly isLocalOnly: boolean;
  readonly hasLocalOnlyVariant: boolean;
  readonly hasSharedVariant: boolean;
  readonly hasMultipleDigests: boolean;
  readonly propagationSummary: WorkbenchSkillPropagationSummary;
  readonly policySummary: WorkbenchSkillPolicySummary;
  readonly bucket: WorkbenchSkillGroupBucket;
  readonly status: WorkbenchSkillStatusSummary;
  readonly environmentEntries: ReadonlyArray<WorkbenchSkillEnvironmentEntry>;
  readonly displayEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly showAllEnvironmentsChip: boolean;
  readonly canonicalTagIds: ReadonlyArray<TagId>;
  readonly isAllTags: boolean;
  readonly hasMixedTagScopes: boolean;
  readonly tagScopeSummary: WorkbenchSkillTagScopeSummary;
  readonly latestUpdatedAt: string | null;
  readonly latestUpdatedAtMs: number;
  readonly syncedEnvironmentCount: number;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const TAG_COLOR_HEX: Record<ProjectIconColor, string> = {
  gray: "#6b7280",
  red: "#dc2626",
  orange: "#ea580c",
  amber: "#d97706",
  yellow: "#ca8a04",
  lime: "#65a30d",
  green: "#16a34a",
  emerald: "#059669",
  teal: "#0d9488",
  cyan: "#0891b2",
  sky: "#0284c7",
  blue: "#2563eb",
  indigo: "#4f46e5",
  violet: "#7c3aed",
  purple: "#9333ea",
  fuchsia: "#c026d3",
  pink: "#db2777",
  rose: "#e11d48",
};

export function tagColorHex(color: ProjectIconColor | undefined): string | null {
  return color ? TAG_COLOR_HEX[color] : null;
}

export function formatSkillBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function stripSkillMarkdownFrontmatter(markdown: string): string {
  const match = markdown.match(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return markdown;
  return markdown.slice(match[0].length).replace(/^\r?\n+/, "");
}

const SKILL_SETTINGS_HASH_PREFIX = "skill-";

export function buildSkillSettingsHash(skillName: string): string {
  return `${SKILL_SETTINGS_HASH_PREFIX}${encodeURIComponent(skillName.trim().toLowerCase())}`;
}

export function parseSkillSettingsHash(hash: string): string | null {
  const trimmed = hash.replace(/^#/, "");
  if (!trimmed.startsWith(SKILL_SETTINGS_HASH_PREFIX)) return null;
  try {
    const decoded = decodeURIComponent(trimmed.slice(SKILL_SETTINGS_HASH_PREFIX.length))
      .trim()
      .toLowerCase();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function toLocalOnlyWorkbenchItem(entry: LocalOnlySkillEntry): WorkbenchSkillItem {
  const installations = new Map<EnvironmentId, SkillInstallation>();
  if (entry.installation !== null) {
    installations.set(entry.originEnvironmentId, entry.installation);
  }
  return {
    kind: "local-only",
    key: `local:${entry.originEnvironmentId}:${entry.skillId}`,
    skillId: entry.skillId,
    originEnvironmentId: entry.originEnvironmentId,
    definition: entry.definition,
    definitionEnvironmentIds: new Set([entry.originEnvironmentId]),
    installations,
    latestRelease: entry.latestRelease,
  };
}

export function buildWorkbenchSkillItems(
  registry: MergedSkillsRegistry,
): ReadonlyArray<WorkbenchSkillItem> {
  const items: Array<WorkbenchSkillItem> = [];
  for (const definition of registry.definitions) {
    items.push({
      kind: "shared",
      key: `shared:${definition.id}`,
      skillId: definition.id,
      originEnvironmentId: null,
      definition,
      definitionEnvironmentIds:
        registry.definitionEnvironmentIdsBySkillId.get(definition.id) ?? new Set(),
      installations: registry.installationsBySkillId.get(definition.id) ?? new Map(),
      latestRelease: registry.latestReleaseBySkillId.get(definition.id) ?? null,
    });
  }
  for (const localEntry of registry.localOnlySkills) {
    items.push(toLocalOnlyWorkbenchItem(localEntry));
  }
  items.sort((left, right) => {
    const byName = compareStrings(
      left.definition.meta.value.name.toLowerCase(),
      right.definition.meta.value.name.toLowerCase(),
    );
    return byName !== 0 ? byName : compareStrings(left.key, right.key);
  });
  return items;
}

export function isCliExportBlockedByTagScope(definition: SkillDefinition): boolean {
  return definition.scope.value.tags.mode === "selected";
}

function resolveBadgeFromCounts(input: {
  readonly conflictCount: number;
  readonly localModifiedCount: number;
  readonly failedCount: number;
  readonly pendingTagsCount: number;
  readonly waitingTransferCount: number;
  readonly downloadingCount: number;
  readonly updateAvailableCount: number;
  readonly isLocalOnly: boolean;
}): WorkbenchSkillBadgeKind {
  if (input.conflictCount > 0) return "version-conflict";
  if (input.localModifiedCount > 0) return "local-modified";
  if (input.failedCount > 0) return "failed";
  if (input.pendingTagsCount > 0) return "pending-tags";
  if (input.waitingTransferCount > 0) return "waiting-transfer";
  if (input.downloadingCount > 0) return "downloading";
  if (input.updateAvailableCount > 0) return "update-available";
  if (input.isLocalOnly) return "local-only";
  return null;
}

function classifyWorkbenchSkillStatus(item: WorkbenchSkillItem): WorkbenchSkillStatusSummary {
  let conflictCount = 0;
  let localModifiedCount = 0;
  let failedCount = 0;
  let pendingTagsCount = 0;
  let waitingTransferCount = 0;
  let downloadingCount = 0;
  let updateAvailableCount = 0;
  let hasCliExport = false;

  for (const installation of item.installations.values()) {
    switch (installation.status) {
      case "version-conflict":
        conflictCount += 1;
        break;
      case "local-modified":
        localModifiedCount += 1;
        break;
      case "failed":
      case "source-unreachable":
        failedCount += 1;
        break;
      case "pending-tags":
        pendingTagsCount += 1;
        break;
      case "waiting-transfer":
        waitingTransferCount += 1;
        break;
      case "downloading":
        downloadingCount += 1;
        break;
      default:
        break;
    }
    if (
      installation.status === "installed" &&
      installation.availableUpstreamDigest !== null &&
      installation.availableUpstreamDigest !== installation.installedDigest
    ) {
      updateAvailableCount += 1;
    }
    if (installation.cliExports.some((entry) => entry.status === "exported")) {
      hasCliExport = true;
    }
  }

  const badge = resolveBadgeFromCounts({
    conflictCount,
    localModifiedCount,
    failedCount,
    pendingTagsCount,
    waitingTransferCount,
    downloadingCount,
    updateAvailableCount,
    isLocalOnly: item.kind === "local-only",
  });

  const needsAttention =
    conflictCount > 0 ||
    localModifiedCount > 0 ||
    failedCount > 0 ||
    pendingTagsCount > 0 ||
    waitingTransferCount > 0 ||
    updateAvailableCount > 0;

  return {
    badge,
    needsAttention,
    conflictCount,
    localModifiedCount,
    failedCount,
    pendingTagsCount,
    waitingTransferCount,
    downloadingCount,
    updateAvailableCount,
    hasCliExport,
  };
}

function itemUpdatedAtMs(item: WorkbenchSkillItem): number {
  let latest = Math.max(
    item.definition.meta.clock.physicalMs,
    item.definition.desiredRelease.clock.physicalMs,
    item.definition.scope.clock.physicalMs,
    item.definition.propagation.clock.physicalMs,
  );
  const createdMs = Date.parse(item.definition.createdAt);
  if (Number.isFinite(createdMs) && createdMs > latest) latest = createdMs;
  if (item.latestRelease) {
    const releaseMs = Date.parse(item.latestRelease.createdAt);
    if (Number.isFinite(releaseMs) && releaseMs > latest) latest = releaseMs;
  }
  for (const installation of item.installations.values()) {
    if (!installation.lastSyncedAt) continue;
    const syncedMs = Date.parse(installation.lastSyncedAt);
    if (Number.isFinite(syncedMs) && syncedMs > latest) latest = syncedMs;
  }
  return latest;
}

function isEnvironmentPropagated(item: WorkbenchSkillItem, envId: EnvironmentId): boolean {
  if (item.kind === "local-only") {
    return item.originEnvironmentId === envId;
  }
  const propagation = item.definition.propagation.value;
  if (propagation.mode === "trusted-all") return true;
  if (propagation.mode === "selected-environments") {
    return propagation.environmentIds.includes(envId);
  }
  return propagation.originEnvironmentId === envId;
}

function variantTagScopeSignature(
  item: WorkbenchSkillItem,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): string {
  const tags = item.definition.scope.value.tags;
  if (tags.mode === "all") return "all";
  const normalized = normalizeCanonicalTagIds(tags.ids, tagRegistry);
  return `selected:${[...normalized].sort(compareStrings).join(",")}`;
}

function comparePrimaryCandidate(left: WorkbenchSkillItem, right: WorkbenchSkillItem): number {
  const leftStatus = classifyWorkbenchSkillStatus(left);
  const rightStatus = classifyWorkbenchSkillStatus(right);
  if (leftStatus.needsAttention !== rightStatus.needsAttention) {
    return leftStatus.needsAttention ? -1 : 1;
  }
  if (left.kind !== right.kind) {
    return left.kind === "shared" ? -1 : 1;
  }
  const timeDiff = itemUpdatedAtMs(right) - itemUpdatedAtMs(left);
  if (timeDiff !== 0) return timeDiff;
  return compareStrings(left.key, right.key);
}

/**
 * Merges same-name skill definitions installed independently across environments into one row
 * while keeping every underlying `WorkbenchSkillItem` intact for per-environment detail actions.
 */
export function groupWorkbenchSkillItems(
  items: ReadonlyArray<WorkbenchSkillItem>,
  options: {
    readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
    readonly tagRegistry: Pick<MergedTagRegistry, "tagsById">;
  },
): ReadonlyArray<WorkbenchSkillGroup> {
  const byName = new Map<string, Array<WorkbenchSkillItem>>();
  for (const item of items) {
    const nameKey = item.definition.meta.value.name.trim().toLowerCase();
    let bucket = byName.get(nameKey);
    if (bucket === undefined) {
      bucket = [];
      byName.set(nameKey, bucket);
    }
    bucket.push(item);
  }

  const connectedOrder = new Map<EnvironmentId, number>(
    options.connectedEnvironmentIds.map((envId, index) => [envId, index]),
  );

  const groups: Array<WorkbenchSkillGroup> = [];
  for (const [nameKey, rawVariants] of byName) {
    const variants = [...rawVariants].sort(comparePrimaryCandidate);
    const primary = variants[0]!;
    const hasLocalOnlyVariant = variants.some((variant) => variant.kind === "local-only");
    const hasSharedVariant = variants.some((variant) => variant.kind === "shared");
    const isLocalOnly = !hasSharedVariant && hasLocalOnlyVariant;
    const key = variants.length === 1 ? primary.key : `group:${nameKey}`;
    const variantKeys = new Set<string>([key, ...variants.map((variant) => variant.key)]);
    const variantOrder = new Map<string, number>(
      variants.map((variant, index) => [variant.key, index]),
    );

    let conflictCount = 0;
    let localModifiedCount = 0;
    let failedCount = 0;
    let pendingTagsCount = 0;
    let waitingTransferCount = 0;
    let downloadingCount = 0;
    let updateAvailableCount = 0;
    let hasCliExport = false;
    let latestUpdatedAtMs = 0;

    const digests = new Set<string>();
    const rawTagIds: Array<TagId> = [];
    const tagSignatures = new Set<string>();
    const propagationModes = new Set<SkillPropagationPolicy["mode"]>();
    const policies = new Set<SkillUpdatePolicy>();

    const envEntryByKey = new Map<string, WorkbenchSkillEnvironmentEntry>();
    const scopedEnvIds = new Set<EnvironmentId>();
    const activeEnvIds = new Set<EnvironmentId>();
    const definitionEnvIds = new Set<EnvironmentId>();

    const recordEnvironmentEntry = (
      envId: EnvironmentId,
      item: WorkbenchSkillItem,
      installation: SkillInstallation | undefined,
    ) => {
      const entryKey = `${envId}\0${item.key}`;
      const candidate: WorkbenchSkillEnvironmentEntry = {
        key: entryKey,
        environmentId: envId,
        item,
        installation,
        desiredDigest: item.definition.desiredRelease.value.digest,
        installedDigest: installation?.installedDigest ?? null,
        hasCliExport:
          installation?.cliExports.some((entry) => entry.status === "exported") ?? false,
      };
      const existing = envEntryByKey.get(entryKey);
      if (
        existing === undefined ||
        (existing.installation === undefined && installation !== undefined)
      ) {
        envEntryByKey.set(entryKey, candidate);
      }
    };

    for (const variant of variants) {
      const variantStatus = classifyWorkbenchSkillStatus(variant);
      conflictCount += variantStatus.conflictCount;
      localModifiedCount += variantStatus.localModifiedCount;
      failedCount += variantStatus.failedCount;
      pendingTagsCount += variantStatus.pendingTagsCount;
      waitingTransferCount += variantStatus.waitingTransferCount;
      downloadingCount += variantStatus.downloadingCount;
      updateAvailableCount += variantStatus.updateAvailableCount;
      if (variantStatus.hasCliExport) hasCliExport = true;

      const variantMs = itemUpdatedAtMs(variant);
      if (variantMs > latestUpdatedAtMs) latestUpdatedAtMs = variantMs;

      digests.add(variant.definition.desiredRelease.value.digest);
      tagSignatures.add(variantTagScopeSignature(variant, options.tagRegistry));
      propagationModes.add(variant.definition.propagation.value.mode);
      policies.add(variant.definition.meta.value.policy);

      if (variant.definition.scope.value.tags.mode === "selected") {
        rawTagIds.push(...variant.definition.scope.value.tags.ids);
      }

      if (variant.kind === "local-only") {
        scopedEnvIds.add(variant.originEnvironmentId);
        definitionEnvIds.add(variant.originEnvironmentId);
        const inst = variant.installations.get(variant.originEnvironmentId);
        if (inst !== undefined && inst.status !== "not-in-scope") {
          activeEnvIds.add(variant.originEnvironmentId);
          if (inst.installedDigest != null) {
            digests.add(inst.installedDigest);
          }
        }
        recordEnvironmentEntry(variant.originEnvironmentId, variant, inst);
      } else {
        const envScope = variant.definition.scope.value.environments;
        if (envScope.mode === "selected") {
          for (const envId of envScope.ids) {
            if (isEnvironmentPropagated(variant, envId)) {
              scopedEnvIds.add(envId);
            }
          }
        }
        for (const envId of variant.definitionEnvironmentIds) {
          definitionEnvIds.add(envId);
          recordEnvironmentEntry(envId, variant, variant.installations.get(envId));
        }
        for (const [envId, inst] of variant.installations) {
          if (inst.status !== "not-in-scope") {
            activeEnvIds.add(envId);
            if (inst.installedDigest != null) {
              digests.add(inst.installedDigest);
            }
          }
          recordEnvironmentEntry(envId, variant, inst);
        }
        for (const envId of options.connectedEnvironmentIds) {
          if (
            !envEntryByKey.has(`${envId}\0${variant.key}`) &&
            isEnvironmentPropagated(variant, envId) &&
            (envScope.mode === "all" || envScope.ids.includes(envId))
          ) {
            recordEnvironmentEntry(envId, variant, variant.installations.get(envId));
          }
        }
      }
    }

    const compareEnvIds = (left: EnvironmentId, right: EnvironmentId): number => {
      const leftIdx = connectedOrder.get(left) ?? Number.MAX_SAFE_INTEGER;
      const rightIdx = connectedOrder.get(right) ?? Number.MAX_SAFE_INTEGER;
      return leftIdx !== rightIdx ? leftIdx - rightIdx : compareStrings(left, right);
    };

    const sortEnvIds = (ids: Iterable<EnvironmentId>): ReadonlyArray<EnvironmentId> =>
      Array.from(new Set(ids)).sort(compareEnvIds);

    const environmentEntries = Array.from(envEntryByKey.values()).sort((left, right) => {
      const byEnv = compareEnvIds(left.environmentId, right.environmentId);
      if (byEnv !== 0) return byEnv;
      const leftVariantIdx = variantOrder.get(left.item.key) ?? Number.MAX_SAFE_INTEGER;
      const rightVariantIdx = variantOrder.get(right.item.key) ?? Number.MAX_SAFE_INTEGER;
      return leftVariantIdx !== rightVariantIdx
        ? leftVariantIdx - rightVariantIdx
        : compareStrings(left.key, right.key);
    });

    const syncedEnvironmentCount = new Set(
      environmentEntries
        .filter((entry) => entry.installation?.status === "installed")
        .map((entry) => entry.environmentId),
    ).size;

    const singleSharedAllScope =
      variants.length === 1 &&
      primary.kind === "shared" &&
      primary.definition.scope.value.environments.mode === "all" &&
      primary.definition.propagation.value.mode === "trusted-all";

    const candidateDisplayEnvIds =
      activeEnvIds.size > 0
        ? sortEnvIds(activeEnvIds)
        : scopedEnvIds.size > 0
          ? sortEnvIds(scopedEnvIds)
          : sortEnvIds(definitionEnvIds);

    const showAllEnvironmentsChip = singleSharedAllScope && candidateDisplayEnvIds.length !== 1;
    const displayEnvironmentIds = showAllEnvironmentsChip ? [] : candidateDisplayEnvIds;

    const badge = resolveBadgeFromCounts({
      conflictCount,
      localModifiedCount,
      failedCount,
      pendingTagsCount,
      waitingTransferCount,
      downloadingCount,
      updateAvailableCount,
      isLocalOnly,
    });
    const needsAttention =
      conflictCount > 0 ||
      localModifiedCount > 0 ||
      failedCount > 0 ||
      pendingTagsCount > 0 ||
      waitingTransferCount > 0 ||
      updateAvailableCount > 0;

    const status: WorkbenchSkillStatusSummary = {
      badge,
      needsAttention,
      conflictCount,
      localModifiedCount,
      failedCount,
      pendingTagsCount,
      waitingTransferCount,
      downloadingCount,
      updateAvailableCount,
      hasCliExport,
    };

    const bucket: WorkbenchSkillGroupBucket = needsAttention
      ? "attention"
      : isLocalOnly
        ? "local"
        : "synced";

    const hasMixedTagScopes = tagSignatures.size > 1;
    const isAllTags = !hasMixedTagScopes && tagSignatures.has("all");
    const tagScopeSummary: WorkbenchSkillTagScopeSummary = hasMixedTagScopes
      ? "mixed"
      : isAllTags
        ? "all"
        : "selected";
    const propagationSummary: WorkbenchSkillPropagationSummary =
      propagationModes.size === 1 ? primary.definition.propagation.value.mode : "mixed";
    const policySummary: WorkbenchSkillPolicySummary =
      policies.size === 1 ? primary.definition.meta.value.policy : "mixed";

    const canonicalTagIds = normalizeCanonicalTagIds(rawTagIds, options.tagRegistry);
    const description =
      variants
        .map((variant) => variant.definition.meta.value.description.trim())
        .find((text) => text.length > 0) ?? "";

    groups.push({
      key,
      nameKey,
      name: primary.definition.meta.value.name,
      description,
      primary,
      variants,
      variantKeys,
      isLocalOnly,
      hasLocalOnlyVariant,
      hasSharedVariant,
      hasMultipleDigests: digests.size > 1,
      propagationSummary,
      policySummary,
      bucket,
      status,
      environmentEntries,
      displayEnvironmentIds,
      showAllEnvironmentsChip,
      canonicalTagIds,
      isAllTags,
      hasMixedTagScopes,
      tagScopeSummary,
      latestUpdatedAt: latestUpdatedAtMs > 0 ? new Date(latestUpdatedAtMs).toISOString() : null,
      latestUpdatedAtMs,
      syncedEnvironmentCount,
    });
  }

  return sortWorkbenchSkillGroups(groups, "name");
}

export function sortWorkbenchSkillGroups(
  groups: ReadonlyArray<WorkbenchSkillGroup>,
  sort: WorkbenchSkillSort,
): ReadonlyArray<WorkbenchSkillGroup> {
  return [...groups].sort((left, right) => {
    if (sort === "updated") {
      const timeDiff = right.latestUpdatedAtMs - left.latestUpdatedAtMs;
      if (timeDiff !== 0) return timeDiff;
    }
    const byName = compareStrings(left.nameKey, right.nameKey);
    return byName !== 0 ? byName : compareStrings(left.key, right.key);
  });
}

export function filterWorkbenchSkillGroups(
  groups: ReadonlyArray<WorkbenchSkillGroup>,
  filters: WorkbenchSkillFilters,
  options: {
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
  },
): ReadonlyArray<WorkbenchSkillGroup> {
  const query = filters.search.trim().toLowerCase();
  const normalizedTagQuery = query.startsWith("#") ? query.slice(1) : query;
  const targetCanonicalTagId =
    filters.tagId === null
      ? null
      : (resolveCanonicalTagId(filters.tagId, options.tagRegistry.tagsById) ?? filters.tagId);
  const scopeKind = filters.scopeKind ?? "all";

  return groups.filter((group) => {
    if (filters.onlyAttention && !group.status.needsAttention) {
      return false;
    }
    if (scopeKind === "local" && !group.hasLocalOnlyVariant) {
      return false;
    }
    if (scopeKind === "synced" && !group.hasSharedVariant) {
      return false;
    }
    if (filters.allowedEnvironmentIds != null) {
      const allowed = filters.allowedEnvironmentIds;
      const matchesAnyAllowed = group.variants.some((item) => {
        if (item.kind === "local-only") {
          return allowed.has(item.originEnvironmentId);
        }
        const envScope = item.definition.scope.value.environments;
        const inTargetScope = Array.from(allowed).some(
          (envId) =>
            isEnvironmentPropagated(item, envId) &&
            (envScope.mode === "all" || envScope.ids.includes(envId)),
        );
        const installedOrDefinedOnAllowed =
          [...item.installations.keys()].some((id) => allowed.has(id)) ||
          [...item.definitionEnvironmentIds].some((id) => allowed.has(id));
        return inTargetScope || installedOrDefinedOnAllowed;
      });
      if (!matchesAnyAllowed) return false;
    }
    if (filters.environmentId !== null) {
      const envId = filters.environmentId;
      const matchesEnv = group.variants.some((item) => {
        if (item.kind === "local-only") {
          return item.originEnvironmentId === envId;
        }
        const envScope = item.definition.scope.value.environments;
        const inTargetScope =
          isEnvironmentPropagated(item, envId) &&
          (envScope.mode === "all" || envScope.ids.includes(envId));
        return (
          inTargetScope || item.installations.has(envId) || item.definitionEnvironmentIds.has(envId)
        );
      });
      if (!matchesEnv) return false;
    }
    if (targetCanonicalTagId !== null) {
      const matchesTag =
        !group.isAllTags &&
        group.canonicalTagIds.some((rawId) => {
          const canonical = resolveCanonicalTagId(rawId, options.tagRegistry.tagsById) ?? rawId;
          return canonical === targetCanonicalTagId;
        });
      if (!matchesTag) return false;
    }
    if (query.length > 0) {
      const matchesName = group.nameKey.includes(query);
      const matchesDesc = group.description.toLowerCase().includes(query);
      const matchesSource = group.variants.some((item) => {
        const source = item.definition.meta.value.source;
        return (
          source.sourceId.toLowerCase().includes(query) ||
          source.locator.toLowerCase().includes(query)
        );
      });
      const matchesEnv = group.environmentEntries.some((entry) => {
        const label = (
          options.environmentLabels.get(entry.environmentId) ?? entry.environmentId
        ).toLowerCase();
        return label.includes(query);
      });
      const matchesTagText = group.canonicalTagIds.some((tagId) => {
        const tagName = (
          options.tagRegistry.activeTagsById.get(tagId)?.name ?? tagId
        ).toLowerCase();
        return (
          `#${tagName}`.includes(query) ||
          (normalizedTagQuery.length > 0 && tagName.includes(normalizedTagQuery))
        );
      });
      if (!matchesName && !matchesDesc && !matchesSource && !matchesEnv && !matchesTagText) {
        return false;
      }
    }
    return true;
  });
}

export function partitionWorkbenchSkillGroups(groups: ReadonlyArray<WorkbenchSkillGroup>): {
  readonly attention: ReadonlyArray<WorkbenchSkillGroup>;
  readonly synced: ReadonlyArray<WorkbenchSkillGroup>;
  readonly local: ReadonlyArray<WorkbenchSkillGroup>;
} {
  const attention: Array<WorkbenchSkillGroup> = [];
  const synced: Array<WorkbenchSkillGroup> = [];
  const local: Array<WorkbenchSkillGroup> = [];
  for (const group of groups) {
    if (group.bucket === "attention") attention.push(group);
    else if (group.bucket === "local") local.push(group);
    else synced.push(group);
  }
  return { attention, synced, local };
}

export interface PolicySkillDiscriminator {
  readonly environmentLabel: string | null;
  readonly detailLabel: string | null;
}

function isPolicySkillInEnvironmentScope(
  item: WorkbenchSkillItem,
  environmentId: EnvironmentId,
): boolean {
  if (item.kind === "local-only") {
    return item.originEnvironmentId === environmentId;
  }
  const envScope = item.definition.scope.value.environments;
  return (
    isEnvironmentPropagated(item, environmentId) &&
    (envScope.mode === "all" || envScope.ids.includes(environmentId))
  );
}

function policySkillRelevanceForEnvironment(
  item: WorkbenchSkillItem,
  environmentId: EnvironmentId,
): number {
  let score = 0;
  const installation = item.installations.get(environmentId);
  const isActiveInstallation = installation !== undefined && installation.status !== "not-in-scope";
  if (isActiveInstallation && installation.installedDigest != null) {
    score += 8;
  }
  if (isActiveInstallation || isPolicySkillInEnvironmentScope(item, environmentId)) {
    score += 4;
  }
  if (item.definitionEnvironmentIds.has(environmentId) || installation !== undefined) {
    score += 2;
  }
  if (item.originEnvironmentId === environmentId) {
    score += 1;
  }
  return score;
}

export function sortPolicySkillItemsForEnvironment(
  items: ReadonlyArray<WorkbenchSkillItem>,
  environmentId: EnvironmentId,
): ReadonlyArray<WorkbenchSkillItem> {
  return [...items].sort((left, right) => {
    const byName = compareStrings(
      left.definition.meta.value.name.trim().toLowerCase(),
      right.definition.meta.value.name.trim().toLowerCase(),
    );
    if (byName !== 0) return byName;
    const relevanceDiff =
      policySkillRelevanceForEnvironment(right, environmentId) -
      policySkillRelevanceForEnvironment(left, environmentId);
    if (relevanceDiff !== 0) return relevanceDiff;
    if (left.kind !== right.kind) return left.kind === "shared" ? -1 : 1;
    return compareStrings(left.key, right.key);
  });
}

function resolvePolicySkillDiscriminatorEnvIds(
  item: WorkbenchSkillItem,
): ReadonlyArray<EnvironmentId> {
  if (item.kind === "local-only") {
    return [item.originEnvironmentId];
  }
  const activeInstallEnvIds = Array.from(item.installations.entries())
    .filter(([, installation]) => installation.status !== "not-in-scope")
    .map(([envId]) => envId);
  const envScope = item.definition.scope.value.environments;
  if (envScope.mode === "selected") {
    const effectiveScopeIds = Array.from(
      new Set(envScope.ids.filter((envId) => isEnvironmentPropagated(item, envId))),
    );
    return effectiveScopeIds.length > 0 ? effectiveScopeIds : activeInstallEnvIds;
  }
  if (activeInstallEnvIds.length > 0) {
    return activeInstallEnvIds;
  }
  const propagation = item.definition.propagation.value;
  if (propagation.mode === "selected-environments" && propagation.environmentIds.length > 0) {
    return Array.from(new Set(propagation.environmentIds));
  }
  return Array.from(new Set([...item.definitionEnvironmentIds, ...item.installations.keys()]));
}

function pickCollisionDetailLabels(
  colliding: ReadonlyArray<WorkbenchSkillItem>,
): ReadonlyMap<string, string> {
  const candidates: ReadonlyArray<(item: WorkbenchSkillItem) => string> = [
    (item) => item.definition.meta.value.source.sourceId.trim(),
    (item) => item.definition.meta.value.source.locator.trim(),
    (item) => item.definition.desiredRelease.value.digest.slice(0, 8),
    (item) => item.skillId.slice(0, 8),
    (item) => item.skillId,
  ];
  for (const extract of candidates) {
    const values = colliding.map(extract);
    if (values.every((value) => value.length > 0) && new Set(values).size === colliding.length) {
      return new Map(colliding.map((item, index) => [item.key, values[index]!] as const));
    }
  }
  return new Map(colliding.map((item) => [item.key, item.key] as const));
}

export function buildPolicySkillDiscriminators(
  items: ReadonlyArray<WorkbenchSkillItem>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
): ReadonlyMap<string, PolicySkillDiscriminator> {
  const byName = new Map<string, Array<WorkbenchSkillItem>>();
  for (const item of items) {
    const normalizedName = item.definition.meta.value.name.trim().toLowerCase();
    let group = byName.get(normalizedName);
    if (group === undefined) {
      group = [];
      byName.set(normalizedName, group);
    }
    group.push(item);
  }

  const discriminators = new Map<string, PolicySkillDiscriminator>();
  for (const group of byName.values()) {
    if (group.length <= 1) continue;

    const envLabelByKey = new Map<string, string | null>();
    const collisionBuckets = new Map<string, Array<WorkbenchSkillItem>>();

    for (const item of group) {
      const envLabels = resolvePolicySkillDiscriminatorEnvIds(item)
        .map((id) => environmentLabels.get(id) ?? id)
        .sort(compareStrings);
      const envLabel = envLabels.length > 0 ? envLabels.join(", ") : null;
      envLabelByKey.set(item.key, envLabel);

      const collisionKey = `${item.kind}\0${envLabel ?? ""}`;
      let bucket = collisionBuckets.get(collisionKey);
      if (bucket === undefined) {
        bucket = [];
        collisionBuckets.set(collisionKey, bucket);
      }
      bucket.push(item);
    }

    for (const bucket of collisionBuckets.values()) {
      if (bucket.length > 1) {
        const detailByKey = pickCollisionDetailLabels(bucket);
        for (const item of bucket) {
          discriminators.set(item.key, {
            environmentLabel: envLabelByKey.get(item.key) ?? null,
            detailLabel: detailByKey.get(item.key) ?? item.skillId.slice(0, 8),
          });
        }
        continue;
      }
      const item = bucket[0]!;
      const envLabel = envLabelByKey.get(item.key) ?? null;
      discriminators.set(item.key, {
        environmentLabel: envLabel,
        detailLabel:
          envLabel !== null
            ? null
            : item.definition.meta.value.source.locator.trim() ||
              item.definition.meta.value.source.sourceId.trim() ||
              item.skillId.slice(0, 8),
      });
    }
  }

  return discriminators;
}

export function pickPreferredSkillEnvironmentId(
  item: WorkbenchSkillItem,
  connectedSkillSyncEnvironmentIds: ReadonlyArray<EnvironmentId>,
  options?: {
    readonly writableEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    readonly definitionEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    readonly requireMaterializedPackage?: boolean | undefined;
  },
): EnvironmentId | null {
  const hasInstalled = (envId: EnvironmentId) => {
    const inst = item.installations.get(envId);
    return inst !== undefined && inst.installedDigest !== null;
  };
  const hasMaterializedPackage = (envId: EnvironmentId) => {
    const inst = item.installations.get(envId);
    return inst !== undefined && (inst.installedDigest !== null || inst.localVersions.length > 0);
  };
  if (item.kind === "local-only") {
    if (!connectedSkillSyncEnvironmentIds.includes(item.originEnvironmentId)) {
      return null;
    }
    if (options?.requireMaterializedPackage === true) {
      return hasMaterializedPackage(item.originEnvironmentId) ? item.originEnvironmentId : null;
    }
    return item.originEnvironmentId;
  }

  const writable = options?.writableEnvironmentIds;
  const definitionHolders = options?.definitionEnvironmentIds ?? item.definitionEnvironmentIds;
  const isWritable = (envId: EnvironmentId) => writable === undefined || writable.has(envId);
  const holdsSkill = (envId: EnvironmentId) =>
    definitionHolders.has(envId) || item.installations.has(envId);

  if (options?.requireMaterializedPackage === true) {
    if (writable !== undefined) {
      for (const envId of connectedSkillSyncEnvironmentIds) {
        if (isWritable(envId) && hasInstalled(envId)) {
          return envId;
        }
      }
      for (const envId of connectedSkillSyncEnvironmentIds) {
        if (isWritable(envId) && hasMaterializedPackage(envId)) {
          return envId;
        }
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (hasInstalled(envId)) {
        return envId;
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (hasMaterializedPackage(envId)) {
        return envId;
      }
    }
    return null;
  }

  if (writable !== undefined) {
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (isWritable(envId) && hasInstalled(envId)) {
        return envId;
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (isWritable(envId) && holdsSkill(envId)) {
        return envId;
      }
    }
  }
  for (const envId of connectedSkillSyncEnvironmentIds) {
    if (hasInstalled(envId)) {
      return envId;
    }
  }
  for (const envId of connectedSkillSyncEnvironmentIds) {
    if (holdsSkill(envId)) {
      return envId;
    }
  }
  return null;
}
