import type { EnvironmentId } from "@t3tools/contracts";

import {
  readSidebarPreferences,
  resolveActiveExcludedEnvironmentIds,
  resolveSidebarEnvironmentId,
  useSidebarPreferences,
} from "../components/sidebar/sidebarPreferences";
import { useEnvironmentIdentities } from "../state/environments";
import { useUiStateStore } from "../uiStateStore";

function resolveEffectiveExcludedEnvironmentIds(input: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly excludedIds: readonly EnvironmentId[];
  readonly legacyEnvironmentId?: EnvironmentId | undefined;
}): ReadonlySet<EnvironmentId> {
  const activeExcluded = resolveActiveExcludedEnvironmentIds(
    input.excludedIds,
    input.environmentIds,
  );
  const legacyId = resolveSidebarEnvironmentId(
    input.legacyEnvironmentId,
    input.environmentIds.map((environmentId) => ({ environmentId })),
  );
  if (legacyId === null) {
    return activeExcluded;
  }
  const merged = new Set(activeExcluded);
  for (const environmentId of input.environmentIds) {
    if (environmentId !== legacyId) {
      merged.add(environmentId);
    }
  }
  return merged;
}

export function filterVisibleEnvironmentIds(
  environmentIds: readonly EnvironmentId[],
  excludedIds: ReadonlySet<EnvironmentId>,
): readonly EnvironmentId[] {
  if (excludedIds.size === 0) return environmentIds;
  return environmentIds.filter((environmentId) => !excludedIds.has(environmentId));
}

export function filterVisibleEnvironments<T extends { readonly environmentId: EnvironmentId }>(
  environments: readonly T[],
  excludedIds: ReadonlySet<EnvironmentId>,
): readonly T[] {
  if (excludedIds.size === 0) return environments;
  return environments.filter((environment) => !excludedIds.has(environment.environmentId));
}

export function readGlobalExcludedEnvironmentIds(
  knownEnvironmentIds: readonly EnvironmentId[],
): ReadonlySet<EnvironmentId> {
  return resolveEffectiveExcludedEnvironmentIds({
    environmentIds: knownEnvironmentIds,
    excludedIds: useUiStateStore.getState().sidebarExcludedEnvironmentIds,
    legacyEnvironmentId: readSidebarPreferences().environmentId,
  });
}

export function useGlobalEnvironmentFilter(
  knownEnvironmentIds?: readonly EnvironmentId[] | undefined,
) {
  const identities = useEnvironmentIdentities();
  const excludedIds = useUiStateStore((state) => state.sidebarExcludedEnvironmentIds);
  const [sidebarPreferences, setSidebarPreferences] = useSidebarPreferences();
  const environmentIds =
    knownEnvironmentIds ?? identities.map((environment) => environment.environmentId);
  const excludedEnvironmentIds = resolveEffectiveExcludedEnvironmentIds({
    environmentIds,
    excludedIds,
    legacyEnvironmentId: sidebarPreferences.environmentId,
  });
  const hasActiveFilter = environmentIds.some((id) => excludedEnvironmentIds.has(id));
  const setExcludedEnvironmentIds = (next: ReadonlySet<EnvironmentId>) => {
    if (sidebarPreferences.environmentId !== undefined) {
      setSidebarPreferences(({ environmentId: _old, ...rest }) => rest);
    }
    useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [...next] });
  };
  const clearEnvironmentFilter = () => {
    setExcludedEnvironmentIds(new Set());
  };
  return {
    excludedEnvironmentIds,
    hasActiveFilter,
    setExcludedEnvironmentIds,
    clearEnvironmentFilter,
  };
}
