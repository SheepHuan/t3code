import {
  type BotPetCatalogSnapshot,
  type BotPetClientSyncApplyInput,
  type BotPetDigest,
  type BotPetGetPackInput,
  type BotPetPackData,
  type BotPetPackManifest,
  type BotPetSyncResult,
  compareBotPetManifestVersion,
  type CustomBotPetId,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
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

export interface ReconcileConnectedBotPetsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly capabilities?: Pick<ExecutionEnvironmentCapabilities, "botPets"> | undefined;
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
  readonly appliedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly transferredPackCount: number;
  readonly failures: ReadonlyArray<ReconcileConnectedBotPetsFailure<E>>;
}

/**
 * Reconciles custom Bot pet packs automatically across all connected machines advertising
 * `capabilities.botPets` and granting `settings:write`. Uses content-hash deduplication so
 * pack bytes are downloaded only when a target lacks the winning digest.
 */
export const reconcileConnectedBotPets = Effect.fn("botPets.reconcileConnectedBotPets")(function* <
  E = unknown,
>(input: ReconcileConnectedBotPetsInput<E>): Effect.fn.Return<ReconcileConnectedBotPetsResult<E>> {
  const seen = new Set<EnvironmentId>();
  const eligible: Array<
    ReconcileConnectedBotPetsEnvironment & { readonly snapshot: BotPetCatalogSnapshot }
  > = [];
  const skippedEnvironmentIds: Array<EnvironmentId> = [];

  for (const env of input.environments) {
    if (seen.has(env.environmentId)) continue;
    seen.add(env.environmentId);
    if (
      env.capabilities?.botPets === true &&
      env.hasWritePermission &&
      env.snapshot !== undefined
    ) {
      eligible.push({ ...env, snapshot: env.snapshot });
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

    const diff = mergeBotPetManifests(target.snapshot.packs, merged.allPacks, localDigests);
    if (diff.changed.length === 0 && diff.missingFromLocal.length === 0) {
      continue;
    }

    const fetchedPacks: Array<BotPetPackData> = [];
    const manifestsToSend: Array<BotPetPackManifest> = [...diff.changed];

    for (const ref of diff.missingFromLocal) {
      const winner = merged.activeById.get(ref.id);
      if (winner === undefined || winner.digest !== ref.digest) continue;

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

      fetchedPacks.push({
        manifest: winner,
        frames: packData.frames,
      });
      manifestsToSend.push(winner);
    }

    if (manifestsToSend.length === 0 && fetchedPacks.length === 0) {
      continue;
    }

    const applied = yield* input.transport
      .syncApply(target.environmentId, {
        payload: {
          manifests: manifestsToSend,
          ...(fetchedPacks.length > 0 ? { packs: fetchedPacks } : {}),
        },
      })
      .pipe(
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
      appliedEnvironmentIds.push(target.environmentId);
      transferredPackCount += fetchedPacks.length;
    }
  }

  return {
    merged,
    eligibleEnvironmentIds,
    skippedEnvironmentIds,
    appliedEnvironmentIds,
    transferredPackCount,
    failures,
  };
});

export interface CreateBotPetAtomsOptions {
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly getEnvironmentCapabilities?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => Pick<ExecutionEnvironmentCapabilities, "botPets"> | undefined;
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
    readCachedPack,
    fetchPack,
    upsert,
    remove,
    reconcileConnected,
  };
}
