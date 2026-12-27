import { useAtomValue } from "@effect/atom-react";
import { createBotPetAtoms, type MergedBotPetCatalog } from "@t3tools/client-runtime/state/botPets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_PET_PACK_STATES,
  type BotPetDigest,
  type BotPetPackData,
  type BotPetPackState,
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

export function useMergedBotPetCatalog(): MergedBotPetCatalog {
  return useAtomValue(botPetAtoms.mergedCatalogAtom);
}

export function useEnvironmentSupportsBotPets(environmentId: EnvironmentId | null): boolean {
  const capableIds = useAtomValue(botPetCapableEnvironmentIdsAtom);
  return environmentId !== null && capableIds.includes(environmentId);
}

export interface CustomBotPetSyncStatus {
  readonly syncedCount: number;
  readonly totalCapableCount: number;
}

const customBotPetSyncCountsAtom = Atom.make(
  (get): ReadonlyMap<CustomBotPetId, CustomBotPetSyncStatus> => {
    const capableIds = get(botPetCapableEnvironmentIdsAtom);
    const merged = get(botPetAtoms.mergedCatalogAtom);
    const totalCapableCount = capableIds.length;
    const result = new Map<CustomBotPetId, CustomBotPetSyncStatus>();
    if (merged.activePacks.length === 0) return result;
    const digestsByEnv = new Map<EnvironmentId, ReadonlyMap<CustomBotPetId, BotPetDigest>>();
    for (const envId of capableIds) {
      const snap = get(botPetAtoms.environmentBotPetsAtom({ environmentId: envId, input: {} }));
      if (!AsyncResult.isSuccess(snap)) continue;
      const byId = new Map<CustomBotPetId, BotPetDigest>();
      for (const pack of snap.value.packs) {
        if (pack.deletedAt === null) {
          byId.set(pack.id, pack.digest);
        }
      }
      digestsByEnv.set(envId, byId);
    }
    for (const pack of merged.activePacks) {
      let syncedCount = 0;
      for (const envDigests of digestsByEnv.values()) {
        if (envDigests.get(pack.id) === pack.digest) {
          syncedCount += 1;
        }
      }
      result.set(pack.id, { syncedCount, totalCapableCount });
    }
    return result;
  },
).pipe(Atom.withLabel("web-bot-pet-sync-counts"));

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
const renderedUrlCache = new Map<BotPetDigest, RenderedBotPetPackUrls>();
const inFlightFetches = new Set<BotPetDigest>();
const urlListeners = new Set<() => void>();

function emitUrlCacheChange(): void {
  for (const listener of urlListeners) listener();
}

function subscribeUrlCache(listener: () => void): () => void {
  urlListeners.add(listener);
  return () => {
    urlListeners.delete(listener);
  };
}

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function materializePackUrls(pack: BotPetPackData): RenderedBotPetPackUrls {
  const existing = renderedUrlCache.get(pack.manifest.digest);
  if (existing !== undefined) return existing;

  const mimeType = pack.manifest.format === "webp" ? "image/webp" : "image/svg+xml";
  const byState: Partial<Record<BotPetPackState, string>> = {};
  for (const state of BOT_PET_PACK_STATES) {
    const encoded = pack.frames[state];
    if (encoded === undefined) continue;
    const blob = new Blob([base64ToUint8Array(encoded)], { type: mimeType });
    byState[state] = URL.createObjectURL(blob);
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
}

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
  const sourceEnvId = digest === null ? undefined : catalog.sourceEnvIdByDigest.get(digest);

  const cachedUrls = useSyncExternalStore(
    subscribeUrlCache,
    () => (digest === null ? null : (renderedUrlCache.get(digest) ?? null)),
    () => null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazily fetches immutable custom pet frames into the module Blob URL cache when rendered
  useEffect(() => {
    if (petId === null || digest === null || sourceEnvId === undefined) return;
    if (renderedUrlCache.has(digest) || inFlightFetches.has(digest)) return;

    const alreadyCached = botPetAtoms.readCachedPack(digest);
    if (alreadyCached !== undefined) {
      materializePackUrls(alreadyCached);
      emitUrlCacheChange();
      return;
    }

    inFlightFetches.add(digest);
    let cancelled = false;
    void runAtomCommand(
      appAtomRegistry,
      botPetAtoms.fetchPack,
      { environmentId: sourceEnvId, id: petId, digest },
      { label: "fetch custom bot pet pack", reportFailure: false },
    ).then(
      (result) => {
        inFlightFetches.delete(digest);
        if (cancelled || result._tag !== "Success") return;
        materializePackUrls(result.value);
        emitUrlCacheChange();
      },
      () => {
        inFlightFetches.delete(digest);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [digest, petId, sourceEnvId]);

  return cachedUrls;
}

/**
 * Automatically bridges custom Bot pet packs across all connected environments advertising
 * `capabilities.botPets` whenever 2+ machines are connected and their catalogs differ.
 */
export function startBotPetBridgeSync(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerunPending = false;
  let lastReconcileSignature = "";

  const computeSignature = (): { readonly readyCount: number; readonly signature: string } => {
    const envIds = appAtomRegistry.get(botPetCapableEnvironmentIdsAtom);
    if (envIds.length < 2) return { readyCount: envIds.length, signature: "" };
    const parts: Array<string> = [];
    let readyCount = 0;
    for (const envId of envIds) {
      const snap = appAtomRegistry.get(
        botPetAtoms.environmentBotPetsAtom({ environmentId: envId, input: {} }),
      );
      if (!AsyncResult.isSuccess(snap)) continue;
      readyCount += 1;
      const items = snap.value.packs
        .map((pack) => `${pack.id}@${pack.digest}:${pack.updatedAt}:${pack.deletedAt ?? ""}`)
        .join(",");
      parts.push(`${envId}=[${items}]`);
    }
    return { readyCount, signature: parts.join("|") };
  };

  const runOnce = () => {
    const { readyCount, signature } = computeSignature();
    if (readyCount < 2 || signature === lastReconcileSignature) return;
    if (running) {
      rerunPending = true;
      return;
    }
    running = true;
    lastReconcileSignature = signature;
    void runAtomCommand(
      appAtomRegistry,
      botPetAtoms.reconcileConnected,
      {},
      { label: "reconcile connected bot pets", reportFailure: false },
    ).finally(() => {
      running = false;
      if (rerunPending) {
        rerunPending = false;
        schedule();
      }
    });
  };

  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runOnce();
    }, 250);
  };

  const unsubCatalog = subscribeAtomChanges(botPetAtoms.mergedCatalogAtom, schedule);
  const unsubEnvs = subscribeAtomChanges(botPetCapableEnvironmentIdsAtom, schedule);
  schedule();

  return () => {
    unsubCatalog();
    unsubEnvs();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
