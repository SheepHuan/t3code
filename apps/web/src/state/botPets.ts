import { useAtomValue } from "@effect/atom-react";
import {
  createBotPetAtoms,
  type MergedBotPetCatalog,
  type ReconcileConnectedBotPetsResult,
} from "@t3tools/client-runtime/state/botPets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_PET_PACK_STATES,
  type BotPetCatalogSnapshot,
  type BotPetDigest,
  type BotPetPackData,
  type BotPetPackState,
  type CustomBotPetId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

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

export interface CustomBotPetSyncStatus {
  readonly syncedCount: number;
  readonly totalCapableCount: number;
}

export function createCustomBotPetSyncCountsAtom(deps: {
  readonly capableEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly mergedCatalogAtom: Atom.Atom<MergedBotPetCatalog>;
  readonly getEnvironmentSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<BotPetCatalogSnapshot, unknown>>;
}): Atom.Atom<ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus>> {
  return Atom.make((get): ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus> => {
    const capableIds = get(deps.capableEnvironmentIdsAtom);
    const merged = get(deps.mergedCatalogAtom);
    const totalCapableCount = capableIds.length;
    const result = new Map<CustomBotPetId, CustomBotPetSyncStatus>();
    if (merged.activePacks.length === 0) return result;
    const packsByEnv = new Map<
      EnvironmentId,
      ReadonlyMap<CustomBotPetId, { readonly digest: BotPetDigest; readonly name: string }>
    >();
    for (const envId of capableIds) {
      const snap = get(deps.getEnvironmentSnapshotAtom(envId));
      if (!AsyncResult.isSuccess(snap)) continue;
      const byId = new Map<
        CustomBotPetId,
        { readonly digest: BotPetDigest; readonly name: string }
      >();
      for (const pack of snap.value.packs) {
        if (pack.deletedAt === null) {
          byId.set(pack.id, { digest: pack.digest, name: pack.name });
        }
      }
      packsByEnv.set(envId, byId);
    }
    for (const pack of merged.activePacks) {
      let syncedCount = 0;
      for (const envPacks of packsByEnv.values()) {
        const candidate = envPacks.get(pack.id);
        if (
          candidate !== undefined &&
          candidate.digest === pack.digest &&
          candidate.name === pack.name
        ) {
          syncedCount += 1;
        }
      }
      result.set(pack.id, { syncedCount, totalCapableCount });
    }
    return result;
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

    const mimeType = pack.manifest.format === "webp" ? "image/webp" : "image/svg+xml";
    const byState: Partial<Record<BotPetPackState, string>> = {};
    try {
      for (const state of BOT_PET_PACK_STATES) {
        const encoded = pack.frames[state];
        if (encoded === undefined) continue;
        const blob = new Blob([base64ToUint8Array(encoded)], { type: mimeType });
        byState[state] = URL.createObjectURL(blob);
      }
    } catch {
      for (const url of Object.values(byState)) {
        if (url !== undefined) URL.revokeObjectURL(url);
      }
      return null;
    }

    const entry: RenderedBotPetPackUrls = {
      digest: pack.manifest.digest,
      format: pack.manifest.format,
      byState,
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

const BRIDGE_SYNC_DEBOUNCE_MS = 250;
const BRIDGE_SYNC_RETRY_BASE_MS = 1_000;
const BRIDGE_SYNC_RETRY_MAX_MS = 30_000;
const BRIDGE_SYNC_MAX_RETRIES = 5;

export function createBotPetBridgeSync(deps: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly capableEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly mergedCatalogAtom: Atom.Atom<MergedBotPetCatalog>;
  readonly getEnvironmentSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<BotPetCatalogSnapshot, unknown>>;
  readonly subscribeAtomChanges: <A>(atom: Atom.Atom<A>, listener: () => void) => () => void;
  readonly runReconcile: () => Promise<
    | {
        readonly _tag: "Success";
        readonly value: Pick<ReconcileConnectedBotPetsResult, "failures" | "skippedEnvironmentIds">;
      }
    | { readonly _tag: string }
  >;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerunPending = false;
  let disposed = false;
  let lastReconcileSignature = "";
  let lastObservedSignature = "";
  let retryAttempts = 0;

  const computeSignature = (): { readonly readyCount: number; readonly signature: string } => {
    const envIds = deps.registry.get(deps.capableEnvironmentIdsAtom);
    if (envIds.length < 2) return { readyCount: envIds.length, signature: "" };
    const parts: Array<string> = [];
    let readyCount = 0;
    for (const envId of envIds) {
      const snap = deps.registry.get(deps.getEnvironmentSnapshotAtom(envId));
      if (!AsyncResult.isSuccess(snap)) continue;
      readyCount += 1;
      const items = snap.value.packs
        .map(
          (pack) =>
            `${pack.id}@${pack.digest}:${pack.name}:${pack.updatedAt}:${pack.deletedAt ?? ""}`,
        )
        .join(",");
      parts.push(`${envId}=[${items}]`);
    }
    return { readyCount, signature: parts.join("|") };
  };

  const schedule = (delayMs = BRIDGE_SYNC_DEBOUNCE_MS) => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runOnce();
    }, delayMs);
  };

  const scheduleRetry = () => {
    lastReconcileSignature = "";
    if (retryAttempts >= BRIDGE_SYNC_MAX_RETRIES) return;
    const backoffMs = Math.min(
      BRIDGE_SYNC_RETRY_MAX_MS,
      BRIDGE_SYNC_RETRY_BASE_MS * 2 ** retryAttempts,
    );
    retryAttempts += 1;
    schedule(backoffMs);
  };

  const onCatalogOrEnvChange = () => {
    if (disposed) return;
    const { readyCount, signature } = computeSignature();
    if (readyCount < 2) {
      lastReconcileSignature = "";
      lastObservedSignature = "";
      retryAttempts = 0;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return;
    }
    if (signature !== lastObservedSignature) {
      lastObservedSignature = signature;
      retryAttempts = 0;
    }
    schedule(BRIDGE_SYNC_DEBOUNCE_MS);
  };

  const runOnce = () => {
    if (disposed) return;
    const { readyCount, signature } = computeSignature();
    if (readyCount < 2) {
      lastReconcileSignature = "";
      lastObservedSignature = "";
      retryAttempts = 0;
      return;
    }
    if (signature === lastReconcileSignature) return;
    if (running) {
      rerunPending = true;
      return;
    }
    running = true;
    void deps
      .runReconcile()
      .then(
        (result) => {
          if (disposed) return;
          const clean =
            result._tag === "Success" &&
            "value" in result &&
            result.value.failures.length === 0 &&
            result.value.skippedEnvironmentIds.length === 0;
          if (clean) {
            if (computeSignature().readyCount >= 2) {
              lastReconcileSignature = signature;
            }
            retryAttempts = 0;
            return;
          }
          scheduleRetry();
        },
        () => {
          if (disposed) return;
          scheduleRetry();
        },
      )
      .finally(() => {
        running = false;
        if (disposed) return;
        if (rerunPending) {
          rerunPending = false;
          schedule(BRIDGE_SYNC_DEBOUNCE_MS);
        }
      });
  };

  const unsubCatalog = deps.subscribeAtomChanges(deps.mergedCatalogAtom, onCatalogOrEnvChange);
  const unsubEnvs = deps.subscribeAtomChanges(deps.capableEnvironmentIdsAtom, onCatalogOrEnvChange);
  onCatalogOrEnvChange();

  return () => {
    disposed = true;
    unsubCatalog();
    unsubEnvs();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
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
