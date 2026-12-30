import {
  type DelegatedTaskFallbackAttribution,
  type EnvironmentId,
  type ModelSelection,
  type PeerCatalogModel,
  type PeerCatalogModelOption,
  type PeerCatalogQuotaStatus,
  type PeerCatalogUnavailableReason,
  type PeerLinkStatus,
  type PeerModelCatalogEntry,
  peerProviderPolicyKey,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderUnavailableFallbackPolicy,
  type ProjectId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  getProviderOptionCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/shared/model";
import {
  exhaustedHttpProviderQuota,
  exhaustedProviderQuota,
  providerUsageSummary,
} from "@t3tools/shared/usageLimits";
import { resolveVirtualModelTarget, virtualModelReference } from "@t3tools/shared/virtualModels";

export interface CatalogModelMatch {
  readonly model: PeerCatalogModel;
  /** Lower is better: 0 exact slug, 1 ci slug, 2 ci name/shortName, 3 normalized exact, 4 token subset. */
  readonly rank: number;
}

function normalizeModelMatchToken(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function modelAliases(model: PeerCatalogModel): ReadonlyArray<string> {
  return [model.slug, model.name, ...(model.shortName ? [model.shortName] : [])];
}

function tokenizeNormalizedModel(value: string): ReadonlyArray<string> {
  return value.split(/\s+/u).filter(Boolean);
}

function tokenCounts(tokens: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function isOrderedSubsequence(
  needles: ReadonlyArray<string>,
  haystack: ReadonlyArray<string>,
): boolean {
  let needleIndex = 0;
  for (const item of haystack) {
    if (needleIndex < needles.length && item === needles[needleIndex]) {
      needleIndex += 1;
    }
  }
  return needleIndex === needles.length;
}

const NUMERIC_TOKEN_PATTERN = /^\d+$/u;

/** Matches a user-supplied model name or slug against a provider's visible catalog. */
export function matchCatalogModel(
  models: ReadonlyArray<PeerCatalogModel>,
  requested: string,
): CatalogModelMatch | undefined {
  const trimmed = requested.trim();
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  const normalizedQuery = normalizeModelMatchToken(trimmed);
  const queryTokens = tokenizeNormalizedModel(normalizedQuery);
  const queryCounts = tokenCounts(queryTokens);
  const queryNumbers = queryTokens.filter((token) => NUMERIC_TOKEN_PATTERN.test(token));

  let best: CatalogModelMatch | undefined;
  const consider = (model: PeerCatalogModel, rank: number) => {
    if (best === undefined || rank < best.rank) {
      best = { model, rank };
    }
  };

  for (const model of models) {
    if (model.slug === trimmed) {
      consider(model, 0);
      continue;
    }
    if (model.slug.toLowerCase() === lower) {
      consider(model, 1);
      continue;
    }
    if (
      model.name.toLowerCase() === lower ||
      (model.shortName !== undefined && model.shortName.toLowerCase() === lower)
    ) {
      consider(model, 2);
      continue;
    }
    if (normalizedQuery.length === 0) continue;
    const normalizedAliases = modelAliases(model).map(normalizeModelMatchToken);
    if (normalizedAliases.some((alias) => alias === normalizedQuery)) {
      consider(model, 3);
      continue;
    }
    if (queryTokens.length > 0) {
      // Match each alias independently with multiplicity and numeric order so e.g. "gpt-5.5" never matches "gpt-5.6" and "gpt-4.5" never matches "gpt-5.4".
      const matchedAlias = normalizedAliases.some((alias) => {
        const aliasTokens = tokenizeNormalizedModel(alias);
        const aliasCounts = tokenCounts(aliasTokens);
        for (const [token, needed] of queryCounts) {
          if ((aliasCounts.get(token) ?? 0) < needed) return false;
        }
        if (queryNumbers.length > 1) {
          const aliasNumbers = aliasTokens.filter((token) => NUMERIC_TOKEN_PATTERN.test(token));
          if (!isOrderedSubsequence(queryNumbers, aliasNumbers)) return false;
        }
        return true;
      });
      if (matchedAlias) {
        consider(model, 4);
      }
    }
  }
  return best;
}

/** Closed-set sanitized unavailable reasons for peer catalog export (never exposes raw host strings). */
export function sanitizeProviderUnavailableReasons(input: {
  readonly provider: ServerProvider;
  readonly orchestrationCapable: boolean;
  readonly quotaExhausted: boolean;
}): ReadonlyArray<PeerCatalogUnavailableReason> {
  const reasons: Array<PeerCatalogUnavailableReason> = [];
  if (!input.provider.enabled) reasons.push("disabled");
  if (!input.provider.installed) reasons.push("not_installed");
  if (input.provider.auth.status === "unauthenticated") reasons.push("unauthenticated");
  if (input.provider.status === "error") reasons.push("error");
  if (input.provider.availability === "unavailable") reasons.push("unavailable");
  if (input.quotaExhausted) reasons.push("quota_exhausted");
  if (!input.orchestrationCapable) reasons.push("unsupported");
  return reasons;
}

/** Tri-state quota telemetry so providers without usage limits stay eligible ("unknown"). */
export function resolveProviderQuotaStatus(input: {
  readonly provider: ServerProvider;
  readonly model: string | null;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly now: number;
}): PeerCatalogQuotaStatus {
  const httpExhausted = exhaustedHttpProviderQuota({
    provider: input.provider,
    now: input.now,
    usageLimitSources: input.usageLimitSources,
  });
  if (httpExhausted !== undefined) return "exhausted";
  const quotaExhausted = exhaustedProviderQuota({
    provider: input.provider,
    model: input.model,
    usageLimitSources: input.usageLimitSources,
    now: input.now,
  });
  if (quotaExhausted !== undefined) return "exhausted";
  const summary = providerUsageSummary(
    input.provider.instanceId,
    input.provider.usageLimits,
    input.usageLimitSources,
  );
  // Active blocking exhaustion is already decided above with time semantics; only treat positive remaining as available.
  if (summary.remaining !== null && summary.remaining > 0) {
    return "available";
  }
  return "unknown";
}

/** Produces a short, host-safe summary for persisted fallback attribution (no raw URLs or host diagnostics). */
export function sanitizeFallbackFailureReason(input: {
  readonly code?: string | undefined;
  readonly transportLossKind?:
    | "unreachable"
    | "sessionNotStarted"
    | "replyLost"
    | "gateway"
    | undefined;
  readonly expired?: boolean | undefined;
  readonly unavailableReasons?:
    | ReadonlyArray<
        PeerCatalogUnavailableReason | "peer_offline" | "peer_expired" | "peer_read_only"
      >
    | undefined;
  readonly environmentLabel?: string | undefined;
}): string {
  if (input.unavailableReasons && input.unavailableReasons.length > 0) {
    return describeUnavailableReasons(input.unavailableReasons, input.environmentLabel);
  }
  const prefix = input.environmentLabel ? `${input.environmentLabel}: ` : "";
  if (input.expired) {
    return `${prefix}linked environment session expired.`;
  }
  if (
    input.transportLossKind === "unreachable" ||
    input.transportLossKind === "sessionNotStarted" ||
    input.transportLossKind === "gateway"
  ) {
    return `${prefix}linked environment is unreachable or offline.`;
  }
  if (input.code === "model_unavailable") {
    return `${prefix}requested model is currently unavailable.`;
  }
  return `${prefix}provider is currently unavailable or out of quota.`;
}

export function serverProviderModelToCatalogModel(input: {
  readonly provider: ServerProvider;
  readonly model: ServerProviderModel;
  readonly isFavorite: boolean;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly now: number;
}): PeerCatalogModel {
  const quotaStatus = resolveProviderQuotaStatus({
    provider: input.provider,
    model: input.model.slug,
    usageLimitSources: input.usageLimitSources,
    now: input.now,
  });
  const optionDescriptors = input.model.capabilities?.optionDescriptors ?? [];
  const options: Array<PeerCatalogModelOption> = [];
  for (const descriptor of optionDescriptors) {
    const defaultValue = getProviderOptionCurrentValue(descriptor);
    const values =
      descriptor.type === "boolean"
        ? [false, true]
        : selectableProviderOptionChoices(descriptor).map((choice) => choice.id);
    if (values.length === 0) continue;
    options.push({
      id: descriptor.id,
      values,
      ...(defaultValue === undefined ? {} : { default: defaultValue }),
    });
  }
  return {
    slug: input.model.slug,
    name: input.model.name,
    ...(input.model.shortName ? { shortName: input.model.shortName } : {}),
    ...(input.model.subProvider ? { subProvider: input.model.subProvider } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(input.isFavorite ? { favorite: true as const } : {}),
    quotaStatus,
  };
}

export interface LocalModelCandidate {
  readonly provider: ServerProvider;
  readonly models: ReadonlyArray<PeerCatalogModel>;
  readonly enabledForProject: boolean;
  readonly orchestrationCapable: boolean;
  readonly executable: boolean;
  readonly quotaStatus: PeerCatalogQuotaStatus;
  readonly unavailableReasons: ReadonlyArray<PeerCatalogUnavailableReason>;
}

export interface SelectedLocalCandidate {
  readonly kind: "local";
  readonly providerInstanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly matchRank: number;
  readonly quotaStatus: PeerCatalogQuotaStatus;
}

export interface SelectedRemoteCandidate {
  readonly kind: "remote";
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly matchRank: number;
  readonly quotaStatus: PeerCatalogQuotaStatus;
}

export interface UnavailableModelCandidate {
  readonly scope: "local" | "remote";
  readonly environmentId?: EnvironmentId;
  readonly environmentLabel?: string;
  readonly peerStatus?: PeerLinkStatus;
  readonly providerInstanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly matchRank: number;
  readonly reason: string;
  readonly reasons: ReadonlyArray<
    PeerCatalogUnavailableReason | "peer_offline" | "peer_expired" | "peer_read_only"
  >;
}

export type CrossEnvironmentModelSelectionResult =
  | SelectedLocalCandidate
  | SelectedRemoteCandidate
  | {
      readonly kind: "unavailable";
      readonly canonical: UnavailableModelCandidate;
      readonly candidates: ReadonlyArray<UnavailableModelCandidate>;
    }
  | { readonly kind: "not_found" };

function quotaRank(status: PeerCatalogQuotaStatus | undefined): number {
  if (status === "available") return 0;
  if (status === "unknown" || status === undefined) return 1;
  return 2;
}

function peerPriorityIndex(
  priority: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
): number {
  const index = priority.indexOf(environmentId);
  return index === -1 ? priority.length : index;
}

function describeUnavailableReasons(
  reasons: ReadonlyArray<
    PeerCatalogUnavailableReason | "peer_offline" | "peer_expired" | "peer_read_only"
  >,
  label?: string,
): string {
  const prefix = label ? `${label}: ` : "";
  if (reasons.includes("peer_expired")) {
    return `${prefix}linked environment session expired.`;
  }
  if (reasons.includes("peer_offline")) {
    return `${prefix}linked environment is unreachable or offline.`;
  }
  if (reasons.includes("peer_read_only")) {
    return `${prefix}linked environment is read-only and cannot run delegated tasks.`;
  }
  if (reasons.includes("quota_exhausted")) {
    return `${prefix}remaining quota is exhausted (0%).`;
  }
  if (reasons.includes("disabled")) {
    return `${prefix}provider is disabled.`;
  }
  if (reasons.includes("not_installed")) {
    return `${prefix}provider CLI is not installed.`;
  }
  if (reasons.includes("unauthenticated")) {
    return `${prefix}provider is not authenticated.`;
  }
  if (reasons.includes("error") || reasons.includes("unavailable")) {
    return `${prefix}provider is currently unavailable.`;
  }
  return `${prefix}provider cannot run a child task.`;
}

/** Deduplicated peer environment IDs offering at least one executable candidate for `requestedModel`. */
export function executableRemoteCandidateEnvironmentIds(input: {
  readonly requestedModel: string;
  readonly explicitEnvironmentId?: EnvironmentId | undefined;
  readonly explicitProviderInstanceId?: ProviderInstanceId | undefined;
  readonly explicitDriverKind?: ProviderDriverKind | undefined;
  readonly peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>;
}): ReadonlyArray<EnvironmentId> {
  const envIds: Array<EnvironmentId> = [];
  for (const peer of input.peerCatalogs) {
    if (
      input.explicitEnvironmentId !== undefined &&
      peer.environmentId !== input.explicitEnvironmentId
    ) {
      continue;
    }
    if (peer.status !== "reachable" || peer.access === "read-only") continue;
    let hasExecutable = false;
    for (const provider of peer.providers) {
      if (
        input.explicitProviderInstanceId !== undefined &&
        provider.providerInstanceId !== input.explicitProviderInstanceId
      ) {
        continue;
      }
      if (
        input.explicitDriverKind !== undefined &&
        provider.driverKind !== input.explicitDriverKind
      ) {
        continue;
      }
      if (!provider.canRunChildTask) continue;
      const matched = matchCatalogModel(provider.models, input.requestedModel);
      if (matched === undefined) continue;
      const effectiveQuota: PeerCatalogQuotaStatus =
        matched.model.quotaStatus === "exhausted" || provider.quotaStatus === "exhausted"
          ? "exhausted"
          : (matched.model.quotaStatus ?? provider.quotaStatus);
      if (effectiveQuota !== "exhausted") {
        hasExecutable = true;
        break;
      }
    }
    if (hasExecutable) envIds.push(peer.environmentId);
  }
  return envIds;
}

/** Deterministic target selector: explicit env first, otherwise local-first then ranked peers. */
export function selectCrossEnvironmentModelCandidate(input: {
  readonly requestedModel: string;
  readonly explicitEnvironmentId?: EnvironmentId | undefined;
  readonly explicitProviderInstanceId?: ProviderInstanceId | undefined;
  readonly explicitDriverKind?: ProviderDriverKind | undefined;
  readonly inheritedInstanceId?: ProviderInstanceId | undefined;
  readonly localCandidates: ReadonlyArray<LocalModelCandidate>;
  readonly peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>;
  readonly peerModelRoutingPriority: ReadonlyArray<EnvironmentId>;
  readonly matchingRepoEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
}): CrossEnvironmentModelSelectionResult {
  const unavailable: Array<UnavailableModelCandidate & { readonly sortTuple: readonly number[] }> =
    [];

  if (input.explicitEnvironmentId === undefined) {
    const localExecutable: Array<SelectedLocalCandidate & { readonly inherited: boolean }> = [];
    for (const candidate of input.localCandidates) {
      if (
        input.explicitProviderInstanceId !== undefined &&
        candidate.provider.instanceId !== input.explicitProviderInstanceId
      ) {
        continue;
      }
      if (
        input.explicitDriverKind !== undefined &&
        candidate.provider.driver !== input.explicitDriverKind
      ) {
        continue;
      }
      const matched = matchCatalogModel(candidate.models, input.requestedModel);
      if (matched === undefined) continue;
      const effectiveQuota: PeerCatalogQuotaStatus =
        matched.model.quotaStatus === "exhausted" || candidate.quotaStatus === "exhausted"
          ? "exhausted"
          : (matched.model.quotaStatus ?? candidate.quotaStatus);
      const canRun =
        candidate.enabledForProject &&
        candidate.orchestrationCapable &&
        candidate.executable &&
        effectiveQuota !== "exhausted";
      if (canRun) {
        localExecutable.push({
          kind: "local",
          providerInstanceId: candidate.provider.instanceId,
          driverKind: candidate.provider.driver,
          model: matched.model.slug,
          matchRank: matched.rank,
          quotaStatus: effectiveQuota,
          inherited: candidate.provider.instanceId === input.inheritedInstanceId,
        });
      } else {
        const reasons: Array<PeerCatalogUnavailableReason> = [...candidate.unavailableReasons];
        if (!candidate.enabledForProject && !reasons.includes("disabled")) reasons.push("disabled");
        if (effectiveQuota === "exhausted" && !reasons.includes("quota_exhausted")) {
          reasons.push("quota_exhausted");
        }
        unavailable.push({
          scope: "local",
          providerInstanceId: candidate.provider.instanceId,
          driverKind: candidate.provider.driver,
          model: matched.model.slug,
          matchRank: matched.rank,
          reasons,
          reason: describeUnavailableReasons(reasons),
          sortTuple: [
            0,
            matched.rank,
            candidate.provider.instanceId === input.inheritedInstanceId ? 0 : 1,
            0,
          ],
        });
      }
    }
    if (localExecutable.length > 0) {
      localExecutable.sort(
        (left, right) =>
          left.matchRank - right.matchRank ||
          Number(right.inherited) - Number(left.inherited) ||
          quotaRank(left.quotaStatus) - quotaRank(right.quotaStatus) ||
          left.providerInstanceId.localeCompare(right.providerInstanceId),
      );
      const chosen = localExecutable[0]!;
      return {
        kind: "local",
        providerInstanceId: chosen.providerInstanceId,
        driverKind: chosen.driverKind,
        model: chosen.model,
        matchRank: chosen.matchRank,
        quotaStatus: chosen.quotaStatus,
      };
    }
  }

  const remoteExecutable: Array<
    SelectedRemoteCandidate & { readonly hasMatchingRepo: boolean; readonly priorityRank: number }
  > = [];

  for (const peer of input.peerCatalogs) {
    if (
      input.explicitEnvironmentId !== undefined &&
      peer.environmentId !== input.explicitEnvironmentId
    ) {
      continue;
    }
    const priorityRank = peerPriorityIndex(input.peerModelRoutingPriority, peer.environmentId);
    const hasMatchingRepo = input.matchingRepoEnvironmentIds?.has(peer.environmentId) === true;

    for (const provider of peer.providers) {
      if (
        input.explicitProviderInstanceId !== undefined &&
        provider.providerInstanceId !== input.explicitProviderInstanceId
      ) {
        continue;
      }
      if (
        input.explicitDriverKind !== undefined &&
        provider.driverKind !== input.explicitDriverKind
      ) {
        continue;
      }
      const matched = matchCatalogModel(provider.models, input.requestedModel);
      if (matched === undefined) continue;
      const effectiveQuota: PeerCatalogQuotaStatus =
        matched.model.quotaStatus === "exhausted" || provider.quotaStatus === "exhausted"
          ? "exhausted"
          : (matched.model.quotaStatus ?? provider.quotaStatus);
      const linkUsable = peer.status === "reachable" && peer.access !== "read-only";
      const canRun = linkUsable && provider.canRunChildTask && effectiveQuota !== "exhausted";
      if (canRun) {
        remoteExecutable.push({
          kind: "remote",
          environmentId: peer.environmentId,
          environmentLabel: peer.label,
          providerInstanceId: provider.providerInstanceId,
          driverKind: provider.driverKind,
          model: matched.model.slug,
          matchRank: matched.rank,
          quotaStatus: effectiveQuota,
          hasMatchingRepo,
          priorityRank,
        });
      } else {
        const reasons: Array<
          PeerCatalogUnavailableReason | "peer_offline" | "peer_expired" | "peer_read_only"
        > = [...provider.unavailableReasons];
        if (peer.status === "expired") reasons.unshift("peer_expired");
        else if (peer.status === "unreachable") reasons.unshift("peer_offline");
        if (peer.access === "read-only") reasons.unshift("peer_read_only");
        if (effectiveQuota === "exhausted" && !reasons.includes("quota_exhausted")) {
          reasons.push("quota_exhausted");
        }
        unavailable.push({
          scope: "remote",
          environmentId: peer.environmentId,
          environmentLabel: peer.label,
          peerStatus: peer.status,
          providerInstanceId: provider.providerInstanceId,
          driverKind: provider.driverKind,
          model: matched.model.slug,
          matchRank: matched.rank,
          reasons,
          reason: describeUnavailableReasons(reasons, peer.label),
          sortTuple: [1, matched.rank, hasMatchingRepo ? 0 : 1, priorityRank],
        });
      }
    }
  }

  if (remoteExecutable.length > 0) {
    remoteExecutable.sort(
      (left, right) =>
        left.matchRank - right.matchRank ||
        Number(right.hasMatchingRepo) - Number(left.hasMatchingRepo) ||
        left.priorityRank - right.priorityRank ||
        quotaRank(left.quotaStatus) - quotaRank(right.quotaStatus) ||
        left.environmentLabel.localeCompare(right.environmentLabel) ||
        left.environmentId.localeCompare(right.environmentId) ||
        left.providerInstanceId.localeCompare(right.providerInstanceId),
    );
    const chosen = remoteExecutable[0]!;
    return {
      kind: "remote",
      environmentId: chosen.environmentId,
      environmentLabel: chosen.environmentLabel,
      providerInstanceId: chosen.providerInstanceId,
      driverKind: chosen.driverKind,
      model: chosen.model,
      matchRank: chosen.matchRank,
      quotaStatus: chosen.quotaStatus,
    };
  }

  if (unavailable.length > 0) {
    unavailable.sort((left, right) => {
      for (let i = 0; i < left.sortTuple.length; i += 1) {
        const diff = (left.sortTuple[i] ?? 0) - (right.sortTuple[i] ?? 0);
        if (diff !== 0) return diff;
      }
      return (
        (left.environmentLabel ?? "").localeCompare(right.environmentLabel ?? "") ||
        (left.environmentId ?? "").localeCompare(right.environmentId ?? "") ||
        left.providerInstanceId.localeCompare(right.providerInstanceId)
      );
    });
    const cleaned = unavailable.map(({ sortTuple: _ignored, ...rest }) => rest);
    return {
      kind: "unavailable",
      canonical: cleaned[0]!,
      candidates: cleaned,
    };
  }

  return { kind: "not_found" };
}

/** In-memory cooldown tracker for virtual-model fallback primary bindings (0s disables cooldown). */
export class VirtualModelFallbackCooldownStore {
  private readonly cooldownUntil = new Map<string, number>();

  private key(virtualModelId: string, selection: Pick<ModelSelection, "instanceId" | "model">) {
    return `${virtualModelId}\0${selection.instanceId}\0${selection.model}`;
  }

  isCoolingDown(
    virtualModelId: string,
    selection: Pick<ModelSelection, "instanceId" | "model">,
    nowMs: number,
  ): boolean {
    const until = this.cooldownUntil.get(this.key(virtualModelId, selection));
    if (until === undefined) return false;
    if (until <= nowMs) {
      this.cooldownUntil.delete(this.key(virtualModelId, selection));
      return false;
    }
    return true;
  }

  recordFailure(
    virtualModelId: string,
    selection: Pick<ModelSelection, "instanceId" | "model">,
    cooldownSeconds: number,
    nowMs: number,
  ): void {
    if (cooldownSeconds <= 0) return;
    this.cooldownUntil.set(this.key(virtualModelId, selection), nowMs + cooldownSeconds * 1_000);
  }
}

function lookupProviderUnavailablePolicy(input: {
  readonly settings: ServerSettings;
  readonly environmentId?: EnvironmentId | undefined;
  readonly providerInstanceId: ProviderInstanceId;
}): ProviderUnavailableFallbackPolicy {
  if (input.environmentId !== undefined) {
    return (
      input.settings.peerProviderPolicies[
        peerProviderPolicyKey(input.environmentId, input.providerInstanceId)
      ] ?? { mode: "error" }
    );
  }
  return (
    input.settings.providerInstances[input.providerInstanceId]?.unavailableFallbackPolicy ?? {
      mode: "error",
    }
  );
}

export type FallbackResolutionResult =
  | { readonly kind: "none" }
  | {
      readonly kind: "fallback";
      readonly selection: ModelSelection;
      readonly attribution: DelegatedTaskFallbackAttribution;
    }
  | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Single-hop resolution of a provider's `unavailableFallbackPolicy`.
 * Never chains into another provider's fallback policy and never returns the failed target itself.
 */
export function resolveProviderUnavailableFallback(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly failed: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly environmentLabel?: string | undefined;
    readonly providerInstanceId: ProviderInstanceId;
    readonly model: string | null;
    readonly reason: string;
  };
  readonly localCandidates: ReadonlyArray<LocalModelCandidate>;
  readonly cooldownStore: VirtualModelFallbackCooldownStore;
  readonly nowMs: number;
}): FallbackResolutionResult {
  const policy = lookupProviderUnavailablePolicy({
    settings: input.settings,
    environmentId: input.failed.environmentId,
    providerInstanceId: input.failed.providerInstanceId,
  });
  if (policy.mode !== "virtual-model-fallback") {
    return { kind: "none" };
  }

  const ref = virtualModelReference(policy.virtualModelId);
  const resolved = resolveVirtualModelTarget(input.settings, ref);
  if (resolved.selection.virtualModelId !== undefined) {
    return {
      kind: "unavailable",
      reason: `Fallback virtual model "${policy.virtualModelId}" is unbound or cyclic.`,
    };
  }

  const isFailedTarget = (candidate: ModelSelection) =>
    input.failed.environmentId === undefined &&
    candidate.instanceId === input.failed.providerInstanceId &&
    candidate.model === input.failed.model;

  const isLocallyExecutable = (candidate: ModelSelection): boolean => {
    if (isFailedTarget(candidate)) return false;
    const local = input.localCandidates.find(
      (entry) => entry.provider.instanceId === candidate.instanceId,
    );
    if (
      local === undefined ||
      !local.enabledForProject ||
      !local.orchestrationCapable ||
      !local.executable ||
      local.quotaStatus === "exhausted"
    ) {
      return false;
    }
    const modelEntry = local.models.find((model) => model.slug === candidate.model);
    if (modelEntry?.quotaStatus === "exhausted") return false;
    return modelEntry !== undefined || local.models.length === 0;
  };

  const primary = resolved.selection as ModelSelection;
  const fallback = resolved.fallbackBinding;
  const primaryOnCooldown =
    resolved.errorCooldownSeconds > 0 &&
    input.cooldownStore.isCoolingDown(policy.virtualModelId, primary, input.nowMs);

  const ordered: ReadonlyArray<ModelSelection> = primaryOnCooldown
    ? [...(fallback ? [fallback] : []), primary]
    : [primary, ...(fallback ? [fallback] : [])];

  for (const candidate of ordered) {
    if (isLocallyExecutable(candidate)) {
      if (candidate !== primary && !primaryOnCooldown) {
        input.cooldownStore.recordFailure(
          policy.virtualModelId,
          primary,
          resolved.errorCooldownSeconds,
          input.nowMs,
        );
      }
      return {
        kind: "fallback",
        selection: candidate,
        attribution: {
          requestedModel: input.failed.model,
          requestedInstanceId: input.failed.providerInstanceId,
          ...(input.failed.environmentId === undefined
            ? {}
            : { requestedEnvironmentId: input.failed.environmentId }),
          ...(input.failed.environmentLabel === undefined
            ? {}
            : { requestedEnvironmentLabel: input.failed.environmentLabel }),
          resolvedInstanceId: candidate.instanceId,
          resolvedModel: candidate.model,
          virtualModelId: policy.virtualModelId,
          reason: input.failed.reason,
        },
      };
    }
  }

  return {
    kind: "unavailable",
    reason: `Fallback virtual model "${policy.virtualModelId}" has no available local target.`,
  };
}
