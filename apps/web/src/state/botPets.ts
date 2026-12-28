import { useAtomValue } from "@effect/atom-react";
import {
  createBotPetAtoms,
  createBotPetBridgeSync,
  deriveCustomBotPetSyncCounts,
  type CustomBotPetSyncCount,
  type MergedBotPetCatalog,
} from "@t3tools/client-runtime/state/botPets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_PET_PACK_STATES,
  type BotPetCatalogSnapshot,
  type BotPetDigest,
  type BotPetPackData,
  type BotPetPackState,
  type BotPetSpriteSheetLayout,
  type CustomBotPetId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export { createBotPetBridgeSync };

/** Only subscribe/sync custom Bot pets against servers advertising `capabilities.botPets`. */
const botPetCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.botPets ===
      true,
  ),
).pipe(Atom.withLabel("web-bot-pet-capable-environment-ids"));

const botPetAtoms = createBotPetAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: botPetCapableEnvironmentIdsAtom,
  getEnvironmentCapabilities: (registry, environmentId) =>
    registry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
});

const EMPTY_CUSTOM_BOT_PET_IDS: ReadonlySet<CustomBotPetId> = new Set();

const environmentActiveBotPetIdsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlySet<CustomBotPetId> => {
    const capableIds = get(botPetCapableEnvironmentIdsAtom);
    if (!capableIds.includes(environmentId)) return EMPTY_CUSTOM_BOT_PET_IDS;
    const snap = get(botPetAtoms.environmentBotPetsAtom({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(snap)) return EMPTY_CUSTOM_BOT_PET_IDS;
    const ids = new Set<CustomBotPetId>();
    for (const pack of snap.value.packs) {
      if (pack.deletedAt === null) ids.add(pack.id);
    }
    return ids;
  }).pipe(Atom.withLabel(`web-bot-pet-env-ids:${environmentId}`)),
);

const botPetDeletePermissionsAtom = Atom.make((get): ReadonlyMap<EnvironmentId, boolean> => {
  const capableIds = get(botPetCapableEnvironmentIdsAtom);
  const map = new Map<EnvironmentId, boolean>();
  for (const envId of capableIds) {
    map.set(envId, get(botPetAtoms.remove.permissionAtom(envId)));
  }
  return map;
}).pipe(Atom.withLabel("web-bot-pet-delete-permissions"));

export function useMergedBotPetCatalog(): MergedBotPetCatalog {
  return useAtomValue(botPetAtoms.mergedCatalogAtom);
}

export function useEnvironmentSupportsBotPets(environmentId: EnvironmentId | null): boolean {
  const capableIds = useAtomValue(botPetCapableEnvironmentIdsAtom);
  return environmentId !== null && capableIds.includes(environmentId);
}

export function useEnvironmentCustomBotPetIds(
  environmentId: EnvironmentId,
): ReadonlySet<CustomBotPetId> {
  return useAtomValue(environmentActiveBotPetIdsAtom(environmentId));
}

export function useBotPetDeletePermissions(): ReadonlyMap<EnvironmentId, boolean> {
  return useAtomValue(botPetDeletePermissionsAtom);
}

export type CustomBotPetSyncStatus = CustomBotPetSyncCount;

export function createCustomBotPetSyncCountsAtom(deps: {
  readonly capableEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly mergedCatalogAtom: Atom.Atom<MergedBotPetCatalog>;
  readonly getEnvironmentSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<BotPetCatalogSnapshot, unknown>>;
}): Atom.Atom<ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus>> {
  return Atom.make((get): ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus> => {
    const capableEnvironmentIds = get(deps.capableEnvironmentIdsAtom);
    const mergedCatalog = get(deps.mergedCatalogAtom);
    const snapshotsByEnv = new Map<EnvironmentId, BotPetCatalogSnapshot | undefined>();
    for (const envId of capableEnvironmentIds) {
      const snap = get(deps.getEnvironmentSnapshotAtom(envId));
      snapshotsByEnv.set(envId, AsyncResult.isSuccess(snap) ? snap.value : undefined);
    }
    return deriveCustomBotPetSyncCounts({
      mergedCatalog,
      capableEnvironmentIds,
      snapshotsByEnv,
    });
  }).pipe(Atom.withLabel("web-bot-pet-sync-counts"));
}

const customBotPetSyncCountsAtom = createCustomBotPetSyncCountsAtom({
  capableEnvironmentIdsAtom: botPetCapableEnvironmentIdsAtom,
  mergedCatalogAtom: botPetAtoms.mergedCatalogAtom,
  getEnvironmentSnapshotAtom: (environmentId) =>
    botPetAtoms.environmentBotPetsAtom({ environmentId, input: {} }),
});

export function useCustomBotPetSyncCounts(): ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus> {
  return useAtomValue(customBotPetSyncCountsAtom);
}

export function useBotPetActions() {
  const upsert = useAtomCommand(botPetAtoms.upsert, { reportFailure: false });
  const remove = useAtomCommand(botPetAtoms.remove, { reportFailure: false });
  const fetchPack = useAtomCommand(botPetAtoms.fetchPack, { reportFailure: false });
  const reconcileConnected = useAtomCommand(botPetAtoms.reconcileConnected, {
    reportFailure: false,
  });

  return { upsert, remove, fetchPack, reconcileConnected };
}

export interface RenderedBotPetPackUrls {
  readonly digest: BotPetDigest;
  readonly format: BotPetPackData["manifest"]["format"];
  readonly byState: Readonly<Partial<Record<BotPetPackState, string>>>;
  readonly sheetUrl?: string | undefined;
  readonly spriteLayout?: BotPetSpriteSheetLayout | undefined;
}

const MAX_OBJECT_URL_PACKS = 48;

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function resolveCustomBotPetSourceEnvId(
  catalog: MergedBotPetCatalog,
  petId: CustomBotPetId | null,
): EnvironmentId | undefined {
  if (petId === null) return undefined;
  const manifest = catalog.activeById.get(petId);
  if (manifest === undefined) return undefined;
  return catalog.sourceEnvIdByPetId.get(petId) ?? catalog.sourceEnvIdByDigest.get(manifest.digest);
}

export interface BotPetPackUrlStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: (digest: BotPetDigest | null) => RenderedBotPetPackUrls | null;
  readonly ensureLoaded: (input: {
    readonly petId: CustomBotPetId;
    readonly digest: BotPetDigest;
    readonly sourceEnvId: EnvironmentId;
  }) => void;
  readonly reset: () => void;
}

export function createBotPetPackUrlStore(deps: {
  readonly readCachedPack: (digest: BotPetDigest) => BotPetPackData | undefined;
  readonly fetchPack: (input: {
    readonly environmentId: EnvironmentId;
    readonly id: CustomBotPetId;
    readonly digest: BotPetDigest;
  }) => Promise<
    { readonly _tag: "Success"; readonly value: BotPetPackData } | { readonly _tag: string }
  >;
}): BotPetPackUrlStore {
  const renderedUrlCache = new Map<BotPetDigest, RenderedBotPetPackUrls>();
  const inFlightFetches = new Set<BotPetDigest>();
  const urlListeners = new Set<() => void>();

  const emitUrlCacheChange = () => {
    for (const listener of urlListeners) listener();
  };

  const materializePackUrls = (pack: BotPetPackData): RenderedBotPetPackUrls | null => {
    const existing = renderedUrlCache.get(pack.manifest.digest);
    if (existing !== undefined) return existing;

    const mimeType = pack.manifest.format === "svg" ? "image/svg+xml" : "image/webp";
    const byState: Partial<Record<BotPetPackState, string>> = {};
    let sheetUrl: string | undefined;
    try {
      for (const state of BOT_PET_PACK_STATES) {
        const encoded = pack.frames[state];
        if (encoded === undefined) continue;
        const blob = new Blob([base64ToUint8Array(encoded)], { type: mimeType });
        byState[state] = URL.createObjectURL(blob);
      }
      if (pack.manifest.format === "spritesheet" && pack.frames.sheet !== undefined) {
        const sheetBlob = new Blob([base64ToUint8Array(pack.frames.sheet)], { type: "image/webp" });
        sheetUrl = URL.createObjectURL(sheetBlob);
      }
    } catch {
      for (const url of Object.values(byState)) {
        if (url !== undefined) URL.revokeObjectURL(url);
      }
      if (sheetUrl !== undefined) URL.revokeObjectURL(sheetUrl);
      return null;
    }

    const entry: RenderedBotPetPackUrls = {
      digest: pack.manifest.digest,
      format: pack.manifest.format,
      byState,
      ...(sheetUrl !== undefined ? { sheetUrl } : {}),
      ...(pack.manifest.spriteLayout !== undefined
        ? { spriteLayout: pack.manifest.spriteLayout }
        : {}),
    };
    renderedUrlCache.set(pack.manifest.digest, entry);
    while (renderedUrlCache.size > MAX_OBJECT_URL_PACKS) {
      const oldest = renderedUrlCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = renderedUrlCache.get(oldest);
      renderedUrlCache.delete(oldest);
      if (evicted !== undefined) {
        for (const url of Object.values(evicted.byState)) {
          if (url !== undefined) URL.revokeObjectURL(url);
        }
        if (evicted.sheetUrl !== undefined) URL.revokeObjectURL(evicted.sheetUrl);
      }
    }
    return entry;
  };

  return {
    subscribe: (listener) => {
      urlListeners.add(listener);
      return () => {
        urlListeners.delete(listener);
      };
    },
    getSnapshot: (digest) => (digest === null ? null : (renderedUrlCache.get(digest) ?? null)),
    ensureLoaded: ({ petId, digest, sourceEnvId }) => {
      if (renderedUrlCache.has(digest) || inFlightFetches.has(digest)) return;

      const alreadyCached = deps.readCachedPack(digest);
      if (alreadyCached !== undefined) {
        if (materializePackUrls(alreadyCached) !== null) {
          emitUrlCacheChange();
        }
        return;
      }

      inFlightFetches.add(digest);
      // Content-addressed packs are immutable; never drop the result when the triggering icon unmounts.
      void deps.fetchPack({ environmentId: sourceEnvId, id: petId, digest }).then(
        (result) => {
          inFlightFetches.delete(digest);
          if (result._tag !== "Success" || !("value" in result)) return;
          if (materializePackUrls(result.value) !== null) {
            emitUrlCacheChange();
          }
        },
        () => {
          inFlightFetches.delete(digest);
        },
      );
    },
    reset: () => {
      for (const entry of renderedUrlCache.values()) {
        for (const url of Object.values(entry.byState)) {
          if (url !== undefined) URL.revokeObjectURL(url);
        }
        if (entry.sheetUrl !== undefined) URL.revokeObjectURL(entry.sheetUrl);
      }
      renderedUrlCache.clear();
      inFlightFetches.clear();
      urlListeners.clear();
    },
  };
}

const defaultPackUrlStore = createBotPetPackUrlStore({
  readCachedPack: (digest) => botPetAtoms.readCachedPack(digest),
  fetchPack: (input) =>
    runAtomCommand(appAtomRegistry, botPetAtoms.fetchPack, input, {
      label: "fetch custom bot pet pack",
      reportFailure: false,
    }),
});

/**
 * Lazily fetches and caches Blob URLs for a custom Bot pet pack keyed by immutable content digest.
 * Renders via `<img src={blobUrl}>` so both WebP and SVG stay strictly sandboxed with zero XSS risk.
 */
export function useCustomBotPetPackUrls(
  petId: CustomBotPetId | null,
): RenderedBotPetPackUrls | null {
  const catalog = useMergedBotPetCatalog();
  const manifest = petId === null ? undefined : catalog.activeById.get(petId);
  const digest = manifest?.digest ?? null;
  const sourceEnvId = resolveCustomBotPetSourceEnvId(catalog, petId);

  const cachedUrls = useSyncExternalStore(
    defaultPackUrlStore.subscribe,
    () => defaultPackUrlStore.getSnapshot(digest),
    () => null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazily fetches immutable custom pet frames into the module Blob URL cache when rendered
  useEffect(() => {
    if (petId === null || digest === null || sourceEnvId === undefined) return;
    defaultPackUrlStore.ensureLoaded({ petId, digest, sourceEnvId });
  }, [digest, petId, sourceEnvId]);

  return cachedUrls;
}

/**
 * Automatically bridges custom Bot pet packs across all connected environments advertising
 * `capabilities.botPets` whenever 2+ machines are connected and their catalogs differ.
 */
export function startBotPetBridgeSync(): () => void {
  return createBotPetBridgeSync({
    registry: appAtomRegistry,
    capableEnvironmentIdsAtom: botPetCapableEnvironmentIdsAtom,
    mergedCatalogAtom: botPetAtoms.mergedCatalogAtom,
    getEnvironmentSnapshotAtom: (environmentId) =>
      botPetAtoms.environmentBotPetsAtom({ environmentId, input: {} }),
    writePermissionsAtom: botPetAtoms.syncWritePermissionsAtom,
    subscribeAtomChanges,
    runReconcile: () =>
      runAtomCommand(
        appAtomRegistry,
        botPetAtoms.reconcileConnected,
        {},
        { label: "reconcile connected bot pets", reportFailure: false },
      ),
  });
}
