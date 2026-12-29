import {
  type BotPetCatalogSnapshot,
  type BotPetClientSyncApplyInput,
  type BotPetDigest,
  type BotPetGetPackInput,
  type BotPetPackData,
  type BotPetPackManifest,
  type BotPetSyncResult,
  compareBotPetManifestVersion,
  CustomBotPetId,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  isValidCustomBotPetId,
  mergeBotPetManifests,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
  withEnvironmentRpcPermissions,
} from "./runtime.ts";

export interface MergedBotPetCatalog {
  /** Non-deleted custom pet packs sorted by name, then id. */
  readonly activePacks: ReadonlyArray<BotPetPackManifest>;
  /** All winning manifests including tombstones. */
  readonly allPacks: ReadonlyArray<BotPetPackManifest>;
  readonly activeById: ReadonlyMap<CustomBotPetId, BotPetPackManifest>;
  /** Maps each winning active pet id to a connected environment that holds that `(id, digest)`. */
  readonly sourceEnvIdByPetId: ReadonlyMap<CustomBotPetId, EnvironmentId>;
  /** Maps a content digest to a connected environment that currently owns that digest. */
  readonly sourceEnvIdByDigest: ReadonlyMap<BotPetDigest, EnvironmentId>;
}

const EMPTY_MERGED_BOT_PET_CATALOG: MergedBotPetCatalog = Object.freeze({
  activePacks: [],
  allPacks: [],
  activeById: new Map<CustomBotPetId, BotPetPackManifest>(),
  sourceEnvIdByPetId: new Map<CustomBotPetId, EnvironmentId>(),
  sourceEnvIdByDigest: new Map<BotPetDigest, EnvironmentId>(),
});

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function deriveMergedBotPetCatalog(
  entries: Iterable<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: BotPetCatalogSnapshot;
  }>,
): MergedBotPetCatalog {
  const byId = new Map<CustomBotPetId, BotPetPackManifest>();
  const sourceEnvIdByPetId = new Map<CustomBotPetId, EnvironmentId>();
  const sourceEnvIdByDigest = new Map<BotPetDigest, EnvironmentId>();

  for (const entry of entries) {
    for (const pack of entry.snapshot.packs) {
      if (pack.deletedAt === null && !sourceEnvIdByDigest.has(pack.digest)) {
        sourceEnvIdByDigest.set(pack.digest, entry.environmentId);
      }
      const existing = byId.get(pack.id);
      if (existing === undefined || compareBotPetManifestVersion(pack, existing) > 0) {
        byId.set(pack.id, pack);
        if (pack.deletedAt === null) {
          sourceEnvIdByPetId.set(pack.id, entry.environmentId);
        } else {
          sourceEnvIdByPetId.delete(pack.id);
        }
      }
    }
  }

  if (byId.size === 0) return EMPTY_MERGED_BOT_PET_CATALOG;

  const allPacks = [...byId.values()].sort(
    (left, right) => compareStrings(left.name, right.name) || compareStrings(left.id, right.id),
  );
  const activePacks: Array<BotPetPackManifest> = [];
  const activeById = new Map<CustomBotPetId, BotPetPackManifest>();
  for (const pack of allPacks) {
    if (pack.deletedAt === null) {
      activePacks.push(pack);
      activeById.set(pack.id, pack);
    }
  }
  return { activePacks, allPacks, activeById, sourceEnvIdByPetId, sourceEnvIdByDigest };
}

export interface CustomBotPetSyncCount {
  readonly syncedCount: number;
  readonly totalCapableCount: number;
}

/**
 * Computes per-pet sync progress across all connected pet-capable environments using already
 * subscribed catalog snapshots (zero extra RPC calls). Counts a machine as synced only when both
 * content digest and display name match the winning manifest.
 */
export function deriveCustomBotPetSyncCounts(input: {
  readonly mergedCatalog: MergedBotPetCatalog;
  readonly capableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly snapshotsByEnv: ReadonlyMap<EnvironmentId, BotPetCatalogSnapshot | undefined>;
}): ReadonlyMap<CustomBotPetId, CustomBotPetSyncCount> {
  const totalCapableCount = input.capableEnvironmentIds.length;
  const counts = new Map<CustomBotPetId, CustomBotPetSyncCount>();
  if (input.mergedCatalog.activePacks.length === 0) return counts;

  for (const winner of input.mergedCatalog.activePacks) {
    let syncedCount = 0;
    for (const environmentId of input.capableEnvironmentIds) {
      const snapshot = input.snapshotsByEnv.get(environmentId);
      if (snapshot === undefined) continue;
      const matched = snapshot.packs.some(
        (pack) =>
          pack.id === winner.id &&
          pack.deletedAt === null &&
          pack.digest === winner.digest &&
          pack.name === winner.name,
      );
      if (matched) syncedCount += 1;
    }
    counts.set(winner.id, { syncedCount, totalCapableCount });
  }
  return counts;
}

/** Derives a valid lowercase CustomBotPetId from any Unicode pet name. */
export function slugifyCustomBotPetId(input: string): CustomBotPetId {
  const ascii = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (ascii.length > 0 && isValidCustomBotPetId(ascii)) {
    return CustomBotPetId.make(ascii);
  }
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(36).slice(0, 6) || "1";
  const candidate = ascii.length > 0 ? `${ascii}-pet` : `pet-${suffix}`;
  return CustomBotPetId.make(isValidCustomBotPetId(candidate) ? candidate : `pet-${suffix}`);
}

/**
 * Picks a collision-free custom pet id when creating a new pet with the same name as an existing
 * active pet (`mochi` -> `mochi-2`, `mochi-3`, ...).
 */
export function disambiguateCustomBotPetId(
  baseId: CustomBotPetId,
  existingIds: ReadonlySet<string> | ReadonlyMap<CustomBotPetId, unknown>,
): CustomBotPetId {
  const hasId = (id: CustomBotPetId): boolean =>
    existingIds instanceof Map ? existingIds.has(id) : existingIds.has(id);
  if (!hasId(baseId)) return baseId;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tail = `-${suffix}`;
    const stem = baseId.slice(0, Math.max(1, 48 - tail.length)).replace(/-+$/g, "") || "pet";
    const candidate = `${stem}${tail}`;
    if (isValidCustomBotPetId(candidate)) {
      const typed = CustomBotPetId.make(candidate);
      if (!hasId(typed)) return typed;
    }
  }
  return baseId;
}

export interface ReconcileConnectedBotPetsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly capabilities?:
    | Pick<ExecutionEnvironmentCapabilities, "botPets" | "botPetSpritesheet">
    | undefined;
  readonly hasWritePermission: boolean;
  readonly snapshot: BotPetCatalogSnapshot | undefined;
}

export interface ReconcileConnectedBotPetsTransport<E = unknown> {
  readonly getPack: (
    environmentId: EnvironmentId,
    input: BotPetGetPackInput,
  ) => Effect.Effect<BotPetPackData, E>;
  readonly syncApply: (
    environmentId: EnvironmentId,
    input: BotPetClientSyncApplyInput,
  ) => Effect.Effect<BotPetSyncResult, E>;
}

export interface ReconcileConnectedBotPetsFailure<E = unknown> {
  readonly stage: "get-pack" | "sync-apply";
  readonly environmentId: EnvironmentId;
  readonly error: E;
  readonly petId?: CustomBotPetId | undefined;
  readonly digest?: BotPetDigest | undefined;
}

export interface ReconcileConnectedBotPetsInput<E = unknown> {
  readonly environments: ReadonlyArray<ReconcileConnectedBotPetsEnvironment>;
  readonly transport: ReconcileConnectedBotPetsTransport<E>;
  readonly packCache?: Map<BotPetDigest, BotPetPackData> | undefined;
  readonly onError?: (failure: ReconcileConnectedBotPetsFailure<E>) => Effect.Effect<void>;
}

export interface ReconcileConnectedBotPetsResult<E = unknown> {
  readonly merged: MergedBotPetCatalog;
  readonly eligibleEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly skippedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /**
   * Capable, writable environments whose initial catalog snapshot was not ready yet. Unlike
   * permanent read-only or legacy environments, these are worth retrying shortly.
   */
  readonly pendingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly appliedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly transferredPackCount: number;
  readonly failures: ReadonlyArray<ReconcileConnectedBotPetsFailure<E>>;
}

/**
 * Reconciles custom Bot pet packs automatically across all connected machines advertising
 * `capabilities.botPets` and granting `settings:write`. Uses content-hash deduplication so
 * pack bytes are downloaded only when a target lacks the winning digest, and sends at most one
 * pack per `syncApply` RPC call so WebSocket payloads stay bounded.
 */
export const reconcileConnectedBotPets = Effect.fn("botPets.reconcileConnectedBotPets")(function* <
  E = unknown,
>(input: ReconcileConnectedBotPetsInput<E>): Effect.fn.Return<ReconcileConnectedBotPetsResult<E>> {
  const seen = new Set<EnvironmentId>();
  const eligible: Array<
    ReconcileConnectedBotPetsEnvironment & { readonly snapshot: BotPetCatalogSnapshot }
  > = [];
  const skippedEnvironmentIds: Array<EnvironmentId> = [];
  const pendingEnvironmentIds: Array<EnvironmentId> = [];

  for (const env of input.environments) {
    if (seen.has(env.environmentId)) continue;
    seen.add(env.environmentId);
    if (env.capabilities?.botPets === true && env.hasWritePermission) {
      if (env.snapshot !== undefined) {
        eligible.push({ ...env, snapshot: env.snapshot });
      } else {
        skippedEnvironmentIds.push(env.environmentId);
        pendingEnvironmentIds.push(env.environmentId);
      }
    } else {
      skippedEnvironmentIds.push(env.environmentId);
    }
  }

  const eligibleEnvironmentIds = eligible.map((env) => env.environmentId);
  const merged = deriveMergedBotPetCatalog(
    eligible.map((env) => ({ environmentId: env.environmentId, snapshot: env.snapshot })),
  );
  if (eligible.length < 2 || merged.allPacks.length === 0) {
    return {
      merged,
      eligibleEnvironmentIds,
      skippedEnvironmentIds,
      pendingEnvironmentIds,
      appliedEnvironmentIds: [],
      transferredPackCount: 0,
      failures: [],
    };
  }

  const cache = input.packCache ?? new Map<BotPetDigest, BotPetPackData>();
  const appliedEnvironmentIds: Array<EnvironmentId> = [];
  const failures: Array<ReconcileConnectedBotPetsFailure<E>> = [];
  let transferredPackCount = 0;

  for (const target of eligible) {
    const localDigests = new Set<string>();
    for (const pack of target.snapshot.packs) {
      if (pack.deletedAt === null) localDigests.add(pack.digest);
    }

    const supportsSpritesheet = target.capabilities?.botPetSpritesheet === true;
    // Older servers advertising only `capabilities.botPets` reject `format: "spritesheet"` in schema validation.
    const compatibleRemotePacks = supportsSpritesheet
      ? merged.allPacks
      : merged.allPacks.filter((pack) => pack.format !== "spritesheet");

    const diff = mergeBotPetManifests(target.snapshot.packs, compatibleRemotePacks, localDigests);
    if (diff.changed.length === 0 && diff.missingFromLocal.length === 0) {
      continue;
    }

    // Group missing manifests by unique digest so identical image bytes are sent once per digest.
    const packsByDigest = new Map<
      BotPetDigest,
      { readonly pack: BotPetPackData; readonly manifests: Array<BotPetPackManifest> }
    >();

    for (const ref of diff.missingFromLocal) {
      const winner = merged.activeById.get(ref.id);
      if (winner === undefined || winner.digest !== ref.digest) continue;

      const existingBatch = packsByDigest.get(ref.digest);
      if (existingBatch !== undefined) {
        existingBatch.manifests.push(winner);
        continue;
      }

      let packData = cache.get(ref.digest);
      if (packData === undefined) {
        const sourceEnvId =
          merged.sourceEnvIdByPetId.get(ref.id) ?? merged.sourceEnvIdByDigest.get(ref.digest);
        if (sourceEnvId === undefined || sourceEnvId === target.environmentId) continue;

        const fetched = yield* input.transport
          .getPack(sourceEnvId, { id: ref.id, digest: ref.digest })
          .pipe(
            Effect.matchEffect({
              onFailure: (error) => {
                const failure: ReconcileConnectedBotPetsFailure<E> = {
                  stage: "get-pack",
                  environmentId: sourceEnvId,
                  error,
                  petId: ref.id,
                  digest: ref.digest,
                };
                failures.push(failure);
                return (
                  input.onError === undefined
                    ? Effect.logWarning("Bot pet pack fetch failed during client bridge sync.", {
                        sourceEnvironmentId: sourceEnvId,
                        petId: ref.id,
                        digest: ref.digest,
                        error,
                      })
                    : input.onError(failure)
                ).pipe(Effect.as(null));
              },
              onSuccess: (data) => Effect.succeed(data),
            }),
          );
        if (fetched === null) continue;
        cachePackInMap(cache, fetched);
        packData = fetched;
      }

      packsByDigest.set(ref.digest, {
        pack: { manifest: winner, frames: packData.frames },
        manifests: [winner],
      });
    }

    const packBatches = [...packsByDigest.values()];
    if (diff.changed.length === 0 && packBatches.length === 0) {
      continue;
    }

    // Send at most 1 pack per syncApply RPC so WebSocket frames stay below size limits.
    const payloads: Array<{
      readonly manifests: ReadonlyArray<BotPetPackManifest>;
      readonly packs?: ReadonlyArray<BotPetPackData>;
    }> = [];
    if (packBatches.length === 0) {
      payloads.push({ manifests: [...diff.changed] });
    } else {
      packBatches.forEach((batch, index) => {
        payloads.push({
          manifests: index === 0 ? [...diff.changed, ...batch.manifests] : batch.manifests,
          packs: [batch.pack],
        });
      });
    }

    let targetApplied = false;
    for (const payload of payloads) {
      const applied = yield* input.transport.syncApply(target.environmentId, { payload }).pipe(
        Effect.matchEffect({
          onFailure: (error) => {
            const failure: ReconcileConnectedBotPetsFailure<E> = {
              stage: "sync-apply",
              environmentId: target.environmentId,
              error,
            };
            failures.push(failure);
            return (
              input.onError === undefined
                ? Effect.logWarning("Bot pet client bridge syncApply failed.", {
                    environmentId: target.environmentId,
                    error,
                  })
                : input.onError(failure)
            ).pipe(Effect.as(null));
          },
          onSuccess: (result) => Effect.succeed(result),
        }),
      );

      if (applied !== null) {
        targetApplied = true;
        transferredPackCount += payload.packs?.length ?? 0;
      }
    }

    if (targetApplied) {
      appliedEnvironmentIds.push(target.environmentId);
    }
  }

  return {
    merged,
    eligibleEnvironmentIds,
    skippedEnvironmentIds,
    pendingEnvironmentIds,
    appliedEnvironmentIds,
    transferredPackCount,
    failures,
  };
});

const BRIDGE_SYNC_DEBOUNCE_MS = 250;
const BRIDGE_SYNC_RETRY_BASE_MS = 1_000;
const BRIDGE_SYNC_RETRY_MAX_MS = 30_000;
const BRIDGE_SYNC_MAX_RETRIES = 5;

export interface CreateBotPetBridgeSyncOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly capableEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly mergedCatalogAtom: Atom.Atom<MergedBotPetCatalog>;
  readonly getEnvironmentSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<BotPetCatalogSnapshot, unknown>>;
  /** Optional write-permission map atom so granting write access later triggers a fresh reconcile. */
  readonly writePermissionsAtom?: Atom.Atom<ReadonlyMap<EnvironmentId, boolean>> | undefined;
  readonly subscribeAtomChanges: <A>(atom: Atom.Atom<A>, listener: () => void) => () => void;
  readonly runReconcile: () => Promise<
    | {
        readonly _tag: "Success";
        readonly value: Pick<ReconcileConnectedBotPetsResult, "failures"> & {
          readonly pendingEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
        };
      }
    | { readonly _tag: string }
  >;
}

/**
 * Shared client-side bridge scheduler used by both Web and Mobile. Retries with bounded
 * exponential backoff only on transient reconcile failures or still-loading snapshots, never
 * spinning on permanent read-only or legacy environments.
 */
export function createBotPetBridgeSync(deps: CreateBotPetBridgeSyncOptions): () => void {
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
    const perms =
      deps.writePermissionsAtom !== undefined
        ? deps.registry.get(deps.writePermissionsAtom)
        : undefined;
    const parts: Array<string> = [];
    let readyCount = 0;
    for (const envId of envIds) {
      const snap = deps.registry.get(deps.getEnvironmentSnapshotAtom(envId));
      if (!AsyncResult.isSuccess(snap)) continue;
      readyCount += 1;
      const canWrite = perms?.get(envId);
      const writeTag = canWrite === undefined ? "" : canWrite ? ":rw" : ":ro";
      const items = snap.value.packs
        .map(
          (pack) =>
            `${pack.id}@${pack.digest}:${pack.name}:${pack.updatedAt}:${pack.deletedAt ?? ""}`,
        )
        .join(",");
      parts.push(`${envId}${writeTag}=[${items}]`);
    }
    return { readyCount, signature: parts.join("|") };
  };

  const schedule = (delayMs = BRIDGE_SYNC_DEBOUNCE_MS) => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- imperative client bridge debounce/backoff scheduler used by Web and Mobile runtimes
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
    if (signature === lastObservedSignature) {
      return;
    }
    lastObservedSignature = signature;
    retryAttempts = 0;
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
    lastObservedSignature = signature;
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
            (result.value.pendingEnvironmentIds?.length ?? 0) === 0;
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
  const unsubPerms =
    deps.writePermissionsAtom !== undefined
      ? deps.subscribeAtomChanges(deps.writePermissionsAtom, onCatalogOrEnvChange)
      : null;
  onCatalogOrEnvChange();

  return () => {
    disposed = true;
    unsubCatalog();
    unsubEnvs();
    unsubPerms?.();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

export interface CreateBotPetAtomsOptions {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly getEnvironmentCapabilities?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => Pick<ExecutionEnvironmentCapabilities, "botPets" | "botPetSpritesheet"> | undefined;
}

const MAX_PACK_CACHE_ENTRIES = 64;

function cachePackInMap(cache: Map<BotPetDigest, BotPetPackData>, pack: BotPetPackData): void {
  cache.delete(pack.manifest.digest);
  cache.set(pack.manifest.digest, pack);
  while (cache.size > MAX_PACK_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function createBotPetAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: CreateBotPetAtomsOptions,
) {
  const packCache = new Map<BotPetDigest, BotPetPackData>();

  const environmentBotPetsAtom = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:bot-pets",
    tag: WS_METHODS.botPetsSubscribe,
    idleTtlMs: 0,
  });

  const upsert = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bot-pets:upsert",
    tag: WS_METHODS.botPetsUpsert,
  });
  const remove = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:bot-pets:delete",
    tag: WS_METHODS.botPetsDelete,
  });
  const syncPermissions = createCommandPermissions(runtime, WS_METHODS.botPetsSyncApply);
  const syncWritePermissionsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, boolean>> = Atom.make(
    (get) => {
      const envIds = get(options.connectedEnvironmentIdsAtom);
      const map = new Map<EnvironmentId, boolean>();
      for (const envId of envIds) {
        map.set(envId, get(syncPermissions.permissionAtom(envId)));
      }
      return map;
    },
  ).pipe(Atom.withLabel("bot-pet-sync-write-permissions"));

  const mergedCatalogAtom: Atom.Atom<MergedBotPetCatalog> = Atom.make((get) => {
    const envIds = get(options.connectedEnvironmentIdsAtom);
    if (envIds.length === 0) return EMPTY_MERGED_BOT_PET_CATALOG;
    const snapshots: Array<{
      readonly environmentId: EnvironmentId;
      readonly snapshot: BotPetCatalogSnapshot;
    }> = [];
    for (const environmentId of envIds) {
      const result = get(environmentBotPetsAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(result)) {
        snapshots.push({ environmentId, snapshot: result.value });
      }
    }
    return deriveMergedBotPetCatalog(snapshots);
  }).pipe(Atom.withLabel("merged-bot-pet-catalog"));

  const readCachedPack = (digest: BotPetDigest): BotPetPackData | undefined =>
    packCache.get(digest);

  const fetchPack = createRuntimeCommand(runtime, {
    label: "environment-data:bot-pets:fetch-pack",
    execute: Effect.fn("botPets.fetchPack")(function* (input: {
      readonly environmentId: EnvironmentId;
      readonly id: CustomBotPetId;
      readonly digest?: BotPetDigest | undefined;
    }) {
      if (input.digest !== undefined) {
        const cached = packCache.get(input.digest);
        if (cached !== undefined) return cached;
      }
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const pack = yield* registry.run(
        input.environmentId,
        requestGuarded(WS_METHODS.botPetsGetPack, {
          id: input.id,
          ...(input.digest !== undefined ? { digest: input.digest } : {}),
        }),
      );
      cachePackInMap(packCache, pack);
      return pack;
    }),
  });

  const reconcileConnected = createRuntimeCommand(runtime, {
    label: "environment-data:bot-pets:reconcile-connected",
    execute: Effect.fn("botPets.reconcileConnected")(function* (
      _input: Record<string, never>,
      atomRegistry: AtomRegistry.AtomRegistry,
    ) {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const connectedIds = atomRegistry.get(options.connectedEnvironmentIdsAtom);
      const environments: Array<ReconcileConnectedBotPetsEnvironment> = [];

      for (const environmentId of connectedIds) {
        const result = atomRegistry.get(environmentBotPetsAtom({ environmentId, input: {} }));
        const snapshot = AsyncResult.isSuccess(result) ? result.value : undefined;
        const capabilities = options.getEnvironmentCapabilities?.(atomRegistry, environmentId);
        const hasWritePermission = atomRegistry.get(syncPermissions.permissionAtom(environmentId));
        environments.push({
          environmentId,
          capabilities,
          hasWritePermission,
          snapshot,
        });
      }

      return yield* reconcileConnectedBotPets({
        environments,
        packCache,
        transport: {
          getPack: (environmentId, packInput) =>
            registry.run(environmentId, requestGuarded(WS_METHODS.botPetsGetPack, packInput)),
          syncApply: (environmentId, applyInput) =>
            registry.run(
              environmentId,
              withEnvironmentRpcPermissions(
                runtime,
                atomRegistry,
              )(requestGuarded(WS_METHODS.botPetsSyncApply, applyInput)),
            ),
        },
      });
    }),
  });

  return {
    environmentBotPetsAtom,
    mergedCatalogAtom,
    syncWritePermissionsAtom,
    readCachedPack,
    fetchPack,
    upsert,
    remove,
    reconcileConnected,
  };
}
