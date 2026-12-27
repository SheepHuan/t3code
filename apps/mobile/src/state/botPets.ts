import { useAtomValue } from "@effect/atom-react";
import { createBotPetAtoms, type MergedBotPetCatalog } from "@t3tools/client-runtime/state/botPets";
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
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { deriveCustomBotPetSyncCounts, type CustomBotPetSyncCount } from "./botPets.logic";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export { deriveCustomBotPetSyncCounts, type CustomBotPetSyncCount };

/** Only subscribe/sync custom Bot pets against servers advertising `capabilities.botPets`. */
const botPetCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.botPets ===
      true,
  ),
).pipe(Atom.withLabel("mobile-bot-pet-capable-environment-ids"));

const botPetAtoms = createBotPetAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: botPetCapableEnvironmentIdsAtom,
  getEnvironmentCapabilities: (registry, environmentId) =>
    registry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
});

export const customBotPetSyncCountsAtom = Atom.make(
  (get): ReadonlyMap<CustomBotPetId, CustomBotPetSyncCount> => {
    const capableIds = get(botPetCapableEnvironmentIdsAtom);
    const mergedCatalog = get(botPetAtoms.mergedCatalogAtom);
    const snapshotsByEnv = new Map<EnvironmentId, BotPetCatalogSnapshot | undefined>();
    for (const environmentId of capableIds) {
      const snapshot = get(botPetAtoms.environmentBotPetsAtom({ environmentId, input: {} }));
      snapshotsByEnv.set(
        environmentId,
        AsyncResult.isSuccess(snapshot) ? snapshot.value : undefined,
      );
    }
    return deriveCustomBotPetSyncCounts({
      mergedCatalog,
      capableEnvironmentIds: capableIds,
      snapshotsByEnv,
    });
  },
).pipe(Atom.withLabel("mobile-custom-bot-pet-sync-counts"));

export function useCustomBotPetSyncCounts(): ReadonlyMap<CustomBotPetId, CustomBotPetSyncCount> {
  return useAtomValue(customBotPetSyncCountsAtom);
}

export function useMergedBotPetCatalog(): MergedBotPetCatalog {
  return useAtomValue(botPetAtoms.mergedCatalogAtom);
}

export function useEnvironmentSupportsBotPets(environmentId: EnvironmentId | null): boolean {
  const capableIds = useAtomValue(botPetCapableEnvironmentIdsAtom);
  return environmentId !== null && capableIds.includes(environmentId);
}

const EMPTY_ENVIRONMENT_BOT_PET_IDS: ReadonlySet<CustomBotPetId> = new Set();
const EMPTY_ENVIRONMENT_BOT_PET_IDS_ATOM = Atom.make(EMPTY_ENVIRONMENT_BOT_PET_IDS).pipe(
  Atom.withLabel("mobile-bot-pet-ids:empty"),
);

const environmentBotPetIdsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlySet<CustomBotPetId> => {
    const snapshot = get(botPetAtoms.environmentBotPetsAtom({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(snapshot)) return EMPTY_ENVIRONMENT_BOT_PET_IDS;
    const ids = new Set<CustomBotPetId>();
    for (const pack of snapshot.value.packs) {
      if (pack.deletedAt === null) ids.add(pack.id);
    }
    return ids;
  }).pipe(Atom.withLabel(`mobile-bot-pet-ids:${environmentId}`)),
);

export function useEnvironmentBotPetIds(
  environmentId: EnvironmentId | null,
): ReadonlySet<CustomBotPetId> {
  return useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_BOT_PET_IDS_ATOM
      : environmentBotPetIdsAtom(environmentId),
  );
}

export function useBotPetActions() {
  const upsert = useAtomCommand(botPetAtoms.upsert, { reportFailure: false });
  const remove = useAtomCommand(botPetAtoms.remove, { reportFailure: false });
  const reconcileConnected = useAtomCommand(botPetAtoms.reconcileConnected, {
    reportFailure: false,
  });

  return { upsert, remove, reconcileConnected };
}

export interface FetchCustomBotPetPackInput {
  readonly environmentId: EnvironmentId;
  readonly id: CustomBotPetId;
  readonly digest?: BotPetDigest | undefined;
}

/** Loads a custom pet's frame bytes from cache or server and refreshes the mobile render cache. */
export function useFetchCustomBotPetPack() {
  const fetchPack = useAtomCommand(botPetAtoms.fetchPack, { reportFailure: false });
  return async (input: FetchCustomBotPetPackInput): Promise<BotPetPackData | null> => {
    if (input.digest !== undefined) {
      const cached = botPetAtoms.readCachedPack(input.digest);
      if (cached !== undefined) {
        materializeMobilePack(cached);
        emitPackCacheChange();
        return cached;
      }
    }
    const result = await fetchPack(input);
    if (result._tag !== "Success") return null;
    materializeMobilePack(result.value);
    emitPackCacheChange();
    return result.value;
  };
}

export interface RenderedMobileBotPetPack {
  readonly digest: BotPetDigest;
  readonly format: BotPetPackData["manifest"]["format"];
  readonly byState: Readonly<Partial<Record<BotPetPackState, string>>>;
}

const MAX_RENDERED_PACKS = 48;
const renderedPackCache = new Map<BotPetDigest, RenderedMobileBotPetPack>();
const inFlightFetches = new Set<BotPetDigest>();
const packListeners = new Set<() => void>();

function emitPackCacheChange(): void {
  for (const listener of packListeners) listener();
}

function subscribePackCache(listener: () => void): () => void {
  packListeners.add(listener);
  return () => {
    packListeners.delete(listener);
  };
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function materializeMobilePack(pack: BotPetPackData): RenderedMobileBotPetPack {
  const existing = renderedPackCache.get(pack.manifest.digest);
  if (existing !== undefined) return existing;

  const byState: Partial<Record<BotPetPackState, string>> = {};
  for (const state of BOT_PET_PACK_STATES) {
    const encoded = pack.frames[state];
    if (encoded === undefined) continue;
    byState[state] =
      pack.manifest.format === "webp"
        ? `data:image/webp;base64,${encoded}`
        : decodeBase64Utf8(encoded);
  }

  const entry: RenderedMobileBotPetPack = {
    digest: pack.manifest.digest,
    format: pack.manifest.format,
    byState,
  };
  renderedPackCache.set(pack.manifest.digest, entry);
  while (renderedPackCache.size > MAX_RENDERED_PACKS) {
    const oldest = renderedPackCache.keys().next().value;
    if (oldest === undefined) break;
    renderedPackCache.delete(oldest);
  }
  return entry;
}

/**
 * Lazily fetches and caches custom Bot pet frames keyed by immutable content digest.
 * WebP frames become data URIs for `<Image>`; static SVG frames decode to XML for `<SvgXml>`.
 */
export function useCustomBotPetPack(petId: CustomBotPetId | null): RenderedMobileBotPetPack | null {
  const catalog = useMergedBotPetCatalog();
  const manifest = petId === null ? undefined : catalog.activeById.get(petId);
  const digest = manifest?.digest ?? null;
  const sourceEnvId =
    petId === null || digest === null
      ? undefined
      : (catalog.sourceEnvIdByPetId.get(petId) ?? catalog.sourceEnvIdByDigest.get(digest));

  const cachedPack = useSyncExternalStore(
    subscribePackCache,
    () => (digest === null ? null : (renderedPackCache.get(digest) ?? null)),
    () => null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazily fetches immutable custom pet frames into the module cache when rendered
  useEffect(() => {
    if (petId === null || digest === null || sourceEnvId === undefined) return;
    if (renderedPackCache.has(digest) || inFlightFetches.has(digest)) return;

    const alreadyCached = botPetAtoms.readCachedPack(digest);
    if (alreadyCached !== undefined) {
      materializeMobilePack(alreadyCached);
      emitPackCacheChange();
      return;
    }

    inFlightFetches.add(digest);
    void runAtomCommand(
      appAtomRegistry,
      botPetAtoms.fetchPack,
      { environmentId: sourceEnvId, id: petId, digest },
      { label: "fetch custom bot pet pack", reportFailure: false },
    ).then(
      (result) => {
        inFlightFetches.delete(digest);
        if (result._tag !== "Success") return;
        materializeMobilePack(result.value);
        emitPackCacheChange();
      },
      () => {
        inFlightFetches.delete(digest);
      },
    );
  }, [digest, petId, sourceEnvId]);

  return cachedPack;
}

const BRIDGE_SYNC_DEBOUNCE_MS = 250;
const BRIDGE_SYNC_INITIAL_RETRY_MS = 2_000;
const BRIDGE_SYNC_MAX_RETRY_MS = 30_000;

/**
 * Automatically bridges custom Bot pet packs across all connected environments advertising
 * `capabilities.botPets` whenever 2+ machines are connected and their catalogs differ.
 */
export function installBotPetBridgeSync(): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerunPending = false;
  let lastReconcileSignature = "";
  let retryDelayMs = BRIDGE_SYNC_INITIAL_RETRY_MS;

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

  const runOnce = () => {
    if (disposed) return;
    const { readyCount, signature } = computeSignature();
    if (readyCount < 2) {
      lastReconcileSignature = "";
      retryDelayMs = BRIDGE_SYNC_INITIAL_RETRY_MS;
      return;
    }
    if (signature === lastReconcileSignature) return;
    if (running) {
      rerunPending = true;
      return;
    }
    running = true;
    void runAtomCommand(
      appAtomRegistry,
      botPetAtoms.reconcileConnected,
      {},
      { label: "reconcile connected bot pets", reportFailure: false },
    )
      .then(
        (result) => {
          const fullyReconciled =
            result._tag === "Success" &&
            result.value.failures.length === 0 &&
            result.value.skippedEnvironmentIds.length === 0;
          if (fullyReconciled) {
            lastReconcileSignature = signature;
            retryDelayMs = BRIDGE_SYNC_INITIAL_RETRY_MS;
            return true;
          }
          lastReconcileSignature = "";
          return false;
        },
        () => {
          lastReconcileSignature = "";
          return false;
        },
      )
      .then((fullyReconciled) => {
        running = false;
        if (disposed) return;
        if (rerunPending) {
          rerunPending = false;
          schedule(BRIDGE_SYNC_DEBOUNCE_MS);
          return;
        }
        if (!fullyReconciled) {
          const delay = retryDelayMs;
          retryDelayMs = Math.min(retryDelayMs * 2, BRIDGE_SYNC_MAX_RETRY_MS);
          schedule(delay);
        }
      });
  };

  const handleCatalogChange = () => {
    retryDelayMs = BRIDGE_SYNC_INITIAL_RETRY_MS;
    schedule(BRIDGE_SYNC_DEBOUNCE_MS);
  };

  const unsubCatalog = appAtomRegistry.subscribe(
    botPetAtoms.mergedCatalogAtom,
    handleCatalogChange,
  );
  const unsubEnvs = appAtomRegistry.subscribe(botPetCapableEnvironmentIdsAtom, handleCatalogChange);
  schedule(BRIDGE_SYNC_DEBOUNCE_MS);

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
