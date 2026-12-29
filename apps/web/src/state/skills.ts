import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  awaitSubscriptionAtomValue,
  createSkillAtoms,
  DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  deriveSkillsBridgeTriggerKey,
  isConvergedSkillsBridgeSubsetShrink,
  parseSkillsBridgeTriggerKey,
  type MergedSkillsRegistry,
  type SkillsBridgeCleanReconcileState,
  type SkillsBridgeTriggerEnvironmentInput,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import { AuthAccessReadScope, sessionGrantsScope, type EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { tagAtoms } from "./tags";
import { useAtomCommand } from "./use-atom-command";

const connectedEnvironmentIdsAtom = environmentSummaries.connectedEnvironmentIdsAtom;
const AUTO_RECONCILE_DEBOUNCE_MS = 200;

/** Connected environments advertising cross-environment skill sync. */
const skillSyncEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.skillSync ===
      true,
  ),
).pipe(Atom.withLabel("web-skill-sync-environment-ids"));

/** Connected environments advertising the skills marketplace discovery APIs. */
const skillMarketplaceEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .skillMarketplace === true,
  ),
).pipe(Atom.withLabel("web-skill-marketplace-environment-ids"));

/** Connected environments whose loaded server config lacks `capabilities.skillSync`. */
const legacyEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter((environmentId) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config !== null && config.environment.capabilities.skillSync !== true;
  }),
).pipe(Atom.withLabel("web-skill-legacy-environment-ids"));

function readTagSnapshot(atomRegistry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  return awaitSubscriptionAtomValue(
    atomRegistry,
    tagAtoms.environmentTagsAtom({ environmentId, input: {} }),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
}

const readTrustedPeerEnvironmentIds = Effect.fn("skills.readTrustedPeerEnvironmentIds")(function* (
  atomRegistry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Effect.fn.Return<ReadonlySet<EnvironmentId> | undefined> {
  const config = atomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (!offersLinkedEnvironments(config)) return undefined;
  const sessionState = yield* awaitSubscriptionAtomValue(
    atomRegistry,
    environmentSession.sessionStateAtom(environmentId),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
  if (sessionState === undefined || !sessionGrantsScope(sessionState, AuthAccessReadScope)) {
    return undefined;
  }
  const list = yield* awaitSubscriptionAtomValue(
    atomRegistry,
    peerLinkEnvironment.list({ environmentId, input: { skipProbe: true } }),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
    { waitForSettled: true },
  );
  if (list === undefined) return undefined;
  const now = yield* DateTime.now;
  const trusted = new Set<EnvironmentId>();
  for (const link of list.links) {
    if (
      link.access === "full-access" &&
      link.status !== "expired" &&
      DateTime.isGreaterThan(link.expiresAt, now)
    ) {
      trusted.add(link.environmentId);
    }
  }
  return trusted;
});

const baseSkillAtoms = createSkillAtoms(connectionAtomRuntime, {
  skillSyncEnvironmentIdsAtom,
  marketplaceEnvironmentIdsAtom: skillMarketplaceEnvironmentIdsAtom,
  legacyEnvironmentIdsAtom,
  connectedEnvironmentIdsAtom,
  getEnvironmentCapabilities: (atomRegistry, environmentId) =>
    atomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  getTagSnapshot: readTagSnapshot,
  getTrustedPeerEnvironmentIds: readTrustedPeerEnvironmentIds,
});

export const skillAtoms = {
  ...baseSkillAtoms,
  marketplacePermissionsAtom: environmentAtomList(
    "web-skill-marketplace-permissions",
    (environmentId) => baseSkillAtoms.marketplaceInstall.permissionAtom(environmentId),
  ),
};

export const hasSkillAttentionAtom = Atom.make((get): boolean => {
  const registry = get(skillAtoms.mergedSkillsRegistryAtom);
  return registry.conflictCount > 0 || registry.failedCount > 0;
}).pipe(Atom.withLabel("web-has-skill-attention"));

export const skillMutatePermissionsAtom = environmentAtomList(
  "web-skill-mutate-permissions",
  (environmentId) => skillAtoms.mutate.permissionAtom(environmentId),
);

export const skillUpdatePolicyPermissionsAtom = environmentAtomList(
  "web-skill-update-policy-permissions",
  (environmentId) => skillAtoms.updatePolicyOrScope.permissionAtom(environmentId),
);

export const skillReadPackageFilePermissionsAtom = environmentAtomList(
  "web-skill-read-package-file-permissions",
  (environmentId) => skillAtoms.readPackageFile.permissionAtom(environmentId),
);

export function useMergedSkillsRegistry(): MergedSkillsRegistry {
  return useAtomValue(skillAtoms.mergedSkillsRegistryAtom);
}

export function useSkillSyncBridgeStatus(): SkillSyncBridgeStatus {
  return useAtomValue(skillAtoms.skillSyncBridgeStatusAtom);
}

export function useSkillActions() {
  const updatePolicyOrScope = useAtomCommand(skillAtoms.updatePolicyOrScope, {
    reportFailure: false,
  });
  const resolveConflict = useAtomCommand(skillAtoms.resolveConflict, { reportFailure: false });
  const setCliExport = useAtomCommand(skillAtoms.setCliExport, { reportFailure: false });
  const readPackageFile = useAtomCommand(skillAtoms.readPackageFile, { reportFailure: false });
  const mutate = useAtomCommand(skillAtoms.mutate, { reportFailure: false });
  const inspect = useAtomCommand(skillAtoms.inspect, { reportFailure: false });
  const marketplaceCatalog = useAtomCommand(skillAtoms.marketplaceCatalog, {
    reportFailure: false,
  });
  const marketplaceSearch = useAtomCommand(skillAtoms.marketplaceSearch, {
    reportFailure: false,
  });
  const marketplacePreview = useAtomCommand(skillAtoms.marketplacePreview, {
    reportFailure: false,
  });
  const marketplaceInstall = useAtomCommand(skillAtoms.marketplaceInstall, {
    reportFailure: false,
  });
  const setBridgeOptIn = useAtomCommand(skillAtoms.setBridgeOptIn, { reportFailure: false });
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });

  return {
    updatePolicyOrScope,
    resolveConflict,
    setCliExport,
    readPackageFile,
    mutate,
    inspect,
    marketplaceCatalog,
    marketplaceSearch,
    marketplacePreview,
    marketplaceInstall,
    setBridgeOptIn,
    reconcileNow,
  };
}

const skillsBridgeTriggerKeyAtom = Atom.make((get): string | null => {
  const connectedEnvIds = get(connectedEnvironmentIdsAtom);
  const skillSyncEnvIds = get(skillSyncEnvironmentIdsAtom);
  if (connectedEnvIds.length < 2 || skillSyncEnvIds.length === 0) return null;

  const skillSyncSet = new Set(skillSyncEnvIds);
  const inputs: Array<SkillsBridgeTriggerEnvironmentInput> = [];

  for (const environmentId of connectedEnvIds) {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const caps = config?.environment.capabilities;
    const supportsTags = caps?.repositoryTags === true;
    const supportsSkills = skillSyncSet.has(environmentId);
    const bridgeOptIn =
      get(serverEnvironment.settingsValueAtom(environmentId))?.skillSyncBridgeOptIn === true;
    // Always read tag/skill atoms so subscriptions stay mounted while waiting for initial frames.
    const tagResult = supportsTags
      ? get(tagAtoms.environmentTagsAtom({ environmentId, input: {} }))
      : undefined;
    const skillResult = supportsSkills
      ? get(skillAtoms.environmentSkillSyncAtom({ environmentId, input: {} }))
      : undefined;

    inputs.push({
      environmentId,
      configLoaded: config !== null,
      supportsTags,
      supportsSkills,
      bridgeOptIn,
      tagResult,
      skillResult,
    });
  }

  return deriveSkillsBridgeTriggerKey(inputs);
}).pipe(Atom.withLabel("web-skills-bridge-trigger-key"));

/**
 * Triggers client-bridge skill & tag reconciliation whenever the settled `skillSync`
 * environment set, tag revisions, skill sync revisions, or bridge opt-in flags change,
 * coalesced via a short debounce and the single-flight coordinator.
 */
export function useAutoReconcileSkillsBridge(): void {
  const reconcileTriggerKey = useAtomValue(skillsBridgeTriggerKeyAtom);
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });
  const lastTriggeredKeyRef = useRef<string | null>(null);
  const lastCleanReconcileRef = useRef<SkillsBridgeCleanReconcileState | null>(null);

  const triggerReconcile = useEffectEvent(
    (key: string, entries: ReadonlyMap<EnvironmentId, string>) => {
      // Clear any prior converged snapshot while a new run is in flight so a mid-flight peer
      // disconnect cannot suppress the follow-up run needed to clear pending/error bridge status.
      lastCleanReconcileRef.current = null;
      void reconcileNow(undefined)
        .then((result) => {
          if (lastTriggeredKeyRef.current !== key) return;
          if (
            AsyncResult.isSuccess(result) &&
            result.value.failures.length === 0 &&
            result.value.pendingEnvironmentIds.length === 0
          ) {
            lastCleanReconcileRef.current = {
              entries,
              legacyEnvironmentIds: new Set(result.value.legacyEnvironmentIds),
            };
          } else {
            lastCleanReconcileRef.current = null;
          }
        })
        .catch(() => {
          if (lastTriggeredKeyRef.current === key) {
            lastCleanReconcileRef.current = null;
          }
        });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces cross-environment skill/tag bridge reconciliation when connected environments, tags, skill revisions, or opt-in flags change
  useEffect(() => {
    if (reconcileTriggerKey === null) {
      lastTriggeredKeyRef.current = null;
      lastCleanReconcileRef.current = null;
      return;
    }
    if (lastTriggeredKeyRef.current === reconcileTriggerKey) return;
    const nextEntries = parseSkillsBridgeTriggerKey(reconcileTriggerKey);
    const shrinkIfConverged = (): boolean => {
      const lastClean = lastCleanReconcileRef.current;
      if (lastClean === null || !isConvergedSkillsBridgeSubsetShrink(lastClean, nextEntries)) {
        return false;
      }
      lastTriggeredKeyRef.current = reconcileTriggerKey;
      lastCleanReconcileRef.current = {
        entries: nextEntries,
        legacyEnvironmentIds: lastClean.legacyEnvironmentIds,
      };
      return true;
    };
    if (shrinkIfConverged()) return;
    const timer = globalThis.setTimeout(() => {
      if (shrinkIfConverged()) return;
      lastTriggeredKeyRef.current = reconcileTriggerKey;
      triggerReconcile(reconcileTriggerKey, nextEntries);
    }, AUTO_RECONCILE_DEBOUNCE_MS);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [reconcileTriggerKey]);
}
