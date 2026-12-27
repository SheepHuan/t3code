// oxlint-disable effecttsgo/node-builtin-import -- atomic blob directory publishing and symlink guards use node:fs directly, matching environmentTheme.ts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  BOT_PET_MAX_PACKS,
  BOT_PET_PACK_STATES,
  BotPetCatalogSnapshot,
  type BotPetDeleteInput,
  type BotPetDigest,
  BotPetError,
  type BotPetGetPackInput,
  type BotPetPackData,
  type BotPetPackFormat,
  type BotPetPackFrames,
  type BotPetPackManifest,
  type BotPetPackState,
  type BotPetSyncPayload,
  type BotPetSyncResult,
  type BotPetUpsertInput,
  compareBotPetManifestVersion,
  type EnvironmentId,
  IsoDateTime,
  mergeBotPetManifests,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { lock } from "proper-lockfile";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { validateBotPetPackFrames } from "./botPetValidation.ts";

const CATALOG_FILE_NAME = ".catalog.json";
const BLOBS_DIR_NAME = "blobs";
const LOCK_FILE_NAME = ".t3-bot-pets.lock";

const decodeCatalogJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(BotPetCatalogSnapshot),
);
const encodeCatalogJson = Schema.encodeEffect(fromJsonStringPretty(BotPetCatalogSnapshot));
const isBotPetError = Schema.is(BotPetError);

export interface BotPetSyncDeltaEvent {
  readonly changed: ReadonlyArray<BotPetPackManifest>;
  readonly sourcePeerEnvironmentId?: EnvironmentId | undefined;
}

function frameExtension(format: BotPetPackFormat): string {
  return format === "webp" ? "webp" : "svg";
}

function toStorageError(message: string, cause?: unknown): BotPetError {
  if (isBotPetError(cause)) return cause;
  return new BotPetError({ reason: "storage", message });
}

function bumpIsoAfter(nowIso: IsoDateTime, existingIso: IsoDateTime): IsoDateTime {
  const nowDt = DateTime.makeUnsafe(nowIso);
  const existingDt = DateTime.makeUnsafe(existingIso);
  if (DateTime.toEpochMillis(nowDt) > DateTime.toEpochMillis(existingDt)) {
    return nowIso;
  }
  return IsoDateTime.make(
    DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(existingDt) + 1)),
  );
}

function readFileGuardedBytes(filePath: string, maxBytes: number): Uint8Array | null {
  let fd: number;
  try {
    if (NodeFS.constants.O_NOFOLLOW === undefined && NodeFS.lstatSync(filePath).isSymbolicLink()) {
      return null;
    }
    fd = NodeFS.openSync(
      filePath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, offset);
  } catch {
    return null;
  } finally {
    NodeFS.closeSync(fd);
  }
}

function listAvailableDigestsSync(botPetsDir: string): Set<string> {
  const blobsDir = NodePath.join(botPetsDir, BLOBS_DIR_NAME);
  const digests = new Set<string>();
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(blobsDir, { withFileTypes: true });
  } catch {
    return digests;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (/^[0-9a-f]{64}$/.test(entry.name)) {
      digests.add(entry.name);
    }
  }
  return digests;
}

export function readCatalogSync(botPetsDir: string): BotPetCatalogSnapshot {
  const catalogPath = NodePath.join(botPetsDir, CATALOG_FILE_NAME);
  const rawBytes = readFileGuardedBytes(catalogPath, 2 * 1024 * 1024);
  if (rawBytes === null) {
    return { packs: [] };
  }
  const text = new TextDecoder().decode(rawBytes);
  const decoded = decodeCatalogJsonExit(text);
  if (decoded._tag === "Failure") {
    return { packs: [] };
  }
  const digests = listAvailableDigestsSync(botPetsDir);
  const validPacks = decoded.value.packs.filter(
    (pack) => pack.deletedAt !== null || digests.has(pack.digest),
  );
  return { packs: validPacks };
}

function writeBlobFramesSync(
  botPetsDir: string,
  digest: BotPetDigest,
  format: BotPetPackFormat,
  decodedFrames: ReadonlyMap<BotPetPackState, Uint8Array>,
): void {
  const blobsDir = NodePath.join(botPetsDir, BLOBS_DIR_NAME);
  const targetDir = NodePath.join(blobsDir, digest);
  if (NodeFS.existsSync(targetDir)) return;
  NodeFS.mkdirSync(blobsDir, { recursive: true });
  const stageDir = NodePath.join(
    blobsDir,
    `.tmp-${digest.slice(0, 12)}-${NodeCrypto.randomUUID().slice(0, 8)}`,
  );
  NodeFS.mkdirSync(stageDir, { recursive: true });
  const ext = frameExtension(format);
  try {
    for (const [state, bytes] of decodedFrames) {
      NodeFS.writeFileSync(NodePath.join(stageDir, `${state}.${ext}`), bytes);
    }
    try {
      NodeFS.renameSync(stageDir, targetDir);
    } catch {
      if (!NodeFS.existsSync(targetDir)) {
        throw new BotPetError({
          reason: "storage",
          message: "Failed to commit custom pet blob directory.",
        });
      }
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    }
  } catch (error) {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

function readBlobFramesSync(
  botPetsDir: string,
  digest: BotPetDigest,
  format: BotPetPackFormat,
): BotPetPackFrames | null {
  const dir = NodePath.join(botPetsDir, BLOBS_DIR_NAME, digest);
  const ext = frameExtension(format);
  const encoded = new Map<BotPetPackState, string>();
  for (const state of BOT_PET_PACK_STATES) {
    const filePath = NodePath.join(dir, `${state}.${ext}`);
    const bytes = readFileGuardedBytes(filePath, 256 * 1024);
    if (bytes === null) continue;
    encoded.set(state, Buffer.from(bytes).toString("base64"));
  }
  const idle = encoded.get("idle");
  if (idle === undefined) return null;
  return {
    idle,
    ...(encoded.has("working") ? { working: encoded.get("working")! } : {}),
    ...(encoded.has("attention") ? { attention: encoded.get("attention")! } : {}),
    ...(encoded.has("stuck") ? { stuck: encoded.get("stuck")! } : {}),
    ...(encoded.has("celebrate") ? { celebrate: encoded.get("celebrate")! } : {}),
  };
}

function pruneOrphanedBlobsSync(
  botPetsDir: string,
  packs: ReadonlyArray<BotPetPackManifest>,
): void {
  const referenced = new Set<string>();
  for (const pack of packs) {
    if (pack.deletedAt === null) referenced.add(pack.digest);
  }
  const blobsDir = NodePath.join(botPetsDir, BLOBS_DIR_NAME);
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(blobsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (/^[0-9a-f]{64}$/.test(entry.name) && !referenced.has(entry.name)) {
      try {
        NodeFS.rmSync(NodePath.join(blobsDir, entry.name), { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of orphaned content blobs.
      }
    }
  }
}

const withBotPetsDirLock = Effect.fn("BotPetService.withDirLock")(function* <A, E, R>(
  botPetsDir: string,
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | BotPetError, R | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(botPetsDir, { recursive: true })
    .pipe(
      Effect.mapError((cause) =>
        toStorageError("Could not initialize the bot-pets directory.", cause),
      ),
    );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(botPetsDir, {
              lockfilePath: NodePath.join(botPetsDir, LOCK_FILE_NAME),
              stale: 60_000,
              retries: { retries: 5, minTimeout: 40, maxTimeout: 250 },
            }),
          catch: (cause) =>
            toStorageError("Could not acquire the custom bot-pets directory lock.", cause),
        }),
        (release) => Effect.promise(() => release().catch(() => undefined)),
      );
      return yield* effect;
    }),
  );
});

export const publishBotPetPackToDir = Effect.fn("BotPetService.publishToDir")(function* (
  botPetsDir: string,
  input: BotPetUpsertInput,
  updatedByEnvironmentId?: EnvironmentId,
) {
  const validated = yield* Effect.try({
    try: () => validateBotPetPackFrames(input.format, input.frames),
    catch: (cause) => toStorageError("Custom pet pack validation failed.", cause),
  });

  const nowIso = input.updatedAt ?? IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

  return yield* withBotPetsDirLock(
    botPetsDir,
    Effect.gen(function* () {
      const current = readCatalogSync(botPetsDir);
      const existing = current.packs.find((pack) => pack.id === input.id);
      const activeOtherCount = current.packs.filter(
        (pack) => pack.deletedAt === null && pack.id !== input.id,
      ).length;
      if (activeOtherCount >= BOT_PET_MAX_PACKS) {
        return yield* new BotPetError({
          reason: "limit_reached",
          message: `At most ${BOT_PET_MAX_PACKS} custom Bot pets can be stored at once. Delete an unused pet first.`,
        });
      }

      const manifest: BotPetPackManifest = {
        id: input.id,
        name: input.name,
        format: input.format,
        digest: validated.digest,
        states: [...validated.states],
        sizeBytes: validated.sizeBytes,
        updatedAt: existing !== undefined ? bumpIsoAfter(nowIso, existing.updatedAt) : nowIso,
        deletedAt: null,
        ...(updatedByEnvironmentId !== undefined ? { updatedByEnvironmentId } : {}),
      };

      yield* Effect.try({
        try: () =>
          writeBlobFramesSync(
            botPetsDir,
            manifest.digest,
            manifest.format,
            validated.decodedFrames,
          ),
        catch: (cause) => toStorageError("Failed to write custom pet pack frames.", cause),
      });

      const nextPacks = [...current.packs.filter((pack) => pack.id !== manifest.id), manifest].sort(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
      const nextSnapshot: BotPetCatalogSnapshot = { packs: nextPacks };
      const encoded = yield* encodeCatalogJson(nextSnapshot).pipe(
        Effect.mapError((cause) => toStorageError("Failed to encode bot-pets catalog.", cause)),
      );
      yield* writeFileStringAtomically({
        filePath: NodePath.join(botPetsDir, CATALOG_FILE_NAME),
        contents: encoded,
      }).pipe(
        Effect.mapError((cause) => toStorageError("Failed to write bot-pets catalog.", cause)),
      );
      pruneOrphanedBlobsSync(botPetsDir, nextPacks);

      return { manifest, snapshot: nextSnapshot };
    }),
  );
});

export const deleteBotPetPackFromDir = Effect.fn("BotPetService.deleteFromDir")(function* (
  botPetsDir: string,
  input: BotPetDeleteInput,
  updatedByEnvironmentId?: EnvironmentId,
) {
  const nowIso = input.updatedAt ?? IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

  return yield* withBotPetsDirLock(
    botPetsDir,
    Effect.gen(function* () {
      const current = readCatalogSync(botPetsDir);
      const existing = current.packs.find((pack) => pack.id === input.id);
      if (existing === undefined) {
        return yield* new BotPetError({
          reason: "not_found",
          message: `Custom pet "${input.id}" was not found.`,
        });
      }

      const bumpedAt = bumpIsoAfter(nowIso, existing.updatedAt);
      const tombstone: BotPetPackManifest = {
        ...existing,
        updatedAt: bumpedAt,
        deletedAt: bumpedAt,
        ...(updatedByEnvironmentId !== undefined ? { updatedByEnvironmentId } : {}),
      };

      const nextPacks = [
        ...current.packs.filter((pack) => pack.id !== tombstone.id),
        tombstone,
      ].sort(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
      const nextSnapshot: BotPetCatalogSnapshot = { packs: nextPacks };
      const encoded = yield* encodeCatalogJson(nextSnapshot).pipe(
        Effect.mapError((cause) => toStorageError("Failed to encode bot-pets catalog.", cause)),
      );
      yield* writeFileStringAtomically({
        filePath: NodePath.join(botPetsDir, CATALOG_FILE_NAME),
        contents: encoded,
      }).pipe(
        Effect.mapError((cause) => toStorageError("Failed to write bot-pets catalog.", cause)),
      );
      pruneOrphanedBlobsSync(botPetsDir, nextPacks);

      return { manifest: tombstone, snapshot: nextSnapshot };
    }),
  );
});

export class BotPetService extends Context.Service<
  BotPetService,
  {
    readonly snapshot: Effect.Effect<BotPetCatalogSnapshot, BotPetError>;
    readonly getPack: (input: BotPetGetPackInput) => Effect.Effect<BotPetPackData, BotPetError>;
    readonly upsert: (input: BotPetUpsertInput) => Effect.Effect<BotPetPackManifest, BotPetError>;
    readonly delete: (input: BotPetDeleteInput) => Effect.Effect<BotPetPackManifest, BotPetError>;
    readonly applyRemoteSync: (
      payload: BotPetSyncPayload,
      sourceEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<BotPetSyncResult, BotPetError>;
    readonly changes: Stream.Stream<BotPetCatalogSnapshot>;
    readonly syncChanges: Stream.Stream<BotPetSyncDeltaEvent>;
  }
>()("t3/botPets/BotPetService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const fsAndPathContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const serverEnvironmentOption = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const botPetsDir = config.botPetsDir;

  const getSelfEnvironmentId: Effect.Effect<EnvironmentId | undefined> = Option.isSome(
    serverEnvironmentOption,
  )
    ? serverEnvironmentOption.value.getEnvironmentId
    : Effect.undefined;

  const mutex = yield* Semaphore.make(1);
  const initialSnapshot = readCatalogSync(botPetsDir);
  const snapshotRef = yield* Ref.make<BotPetCatalogSnapshot>(initialSnapshot);
  const pathMissing = yield* Ref.make(false);
  const snapshotPubSub = yield* PubSub.unbounded<BotPetCatalogSnapshot>();
  const syncDeltaPubSub = yield* PubSub.unbounded<BotPetSyncDeltaEvent>();

  const snapshotsEqual = (left: BotPetCatalogSnapshot, right: BotPetCatalogSnapshot): boolean =>
    JSON.stringify(left) === JSON.stringify(right);

  const publishLocalState = Effect.fn("BotPetService.publishLocalState")(function* (
    next: BotPetCatalogSnapshot,
    changedManifests: ReadonlyArray<BotPetPackManifest>,
    sourcePeerEnvironmentId?: EnvironmentId,
  ) {
    const previous = yield* Ref.getAndSet(snapshotRef, next);
    if (!snapshotsEqual(previous, next)) {
      yield* PubSub.publish(snapshotPubSub, next);
    }
    if (changedManifests.length > 0) {
      yield* PubSub.publish(syncDeltaPubSub, {
        changed: changedManifests,
        ...(sourcePeerEnvironmentId !== undefined ? { sourcePeerEnvironmentId } : {}),
      });
    }
  });

  const reloadFromDisk = Effect.fn("BotPetService.reloadFromDisk")(function* () {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(snapshotRef);
        const disk = readCatalogSync(botPetsDir);
        if (snapshotsEqual(current, disk)) return disk;

        const currentById = new Map(current.packs.map((pack) => [pack.id, pack]));
        const changed = disk.packs.filter((pack) => {
          const prev = currentById.get(pack.id);
          return prev === undefined || compareBotPetManifestVersion(pack, prev) !== 0;
        });
        yield* publishLocalState(disk, changed);
        return disk;
      }),
    );
  });

  const watchDirectory = (directory: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        const events = fileSystem.watch(directory, { onReady: markReady }).pipe(
          Stream.as(undefined),
          Stream.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Stream.empty,
          ),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(markReady)),
        );
        return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
      }),
    );

  // Watch the bot-pets directory so external CLI publishes (`t3 bot-pet publish/generate`) sync live.
  yield* watchDirectoryPath(
    botPetsDir,
    watchDirectory(botPetsDir),
    Ref.getAndSet(pathMissing, false),
  ).pipe(
    Stream.debounce(Duration.millis(120)),
    Stream.runForEach(() => reloadFromDisk().pipe(Effect.ignore)),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  const snapshot: BotPetService["Service"]["snapshot"] = Ref.get(snapshotRef).pipe(
    Effect.withSpan("BotPetService.snapshot"),
  );

  const getPack: BotPetService["Service"]["getPack"] = Effect.fn("BotPetService.getPack")(
    function* (input) {
      const current = yield* Ref.get(snapshotRef);
      const manifest = current.packs.find(
        (pack) =>
          pack.id === input.id &&
          pack.deletedAt === null &&
          (input.digest === undefined || pack.digest === input.digest),
      );
      if (manifest === undefined) {
        return yield* new BotPetError({
          reason: "not_found",
          message: `Custom pet pack "${input.id}" was not found.`,
        });
      }
      const frames = readBlobFramesSync(botPetsDir, manifest.digest, manifest.format);
      if (frames === null) {
        return yield* new BotPetError({
          reason: "not_found",
          message: `Custom pet pack frames for "${input.id}" are missing on disk.`,
        });
      }
      return { manifest, frames } satisfies BotPetPackData;
    },
  );

  const upsert: BotPetService["Service"]["upsert"] = Effect.fn("BotPetService.upsert")(
    function* (input) {
      const selfId = yield* getSelfEnvironmentId;
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* publishBotPetPackToDir(botPetsDir, input, selfId);
          yield* publishLocalState(result.snapshot, [result.manifest]);
          return result.manifest;
        }).pipe(Effect.provide(fsAndPathContext)),
      );
    },
  );

  const remove: BotPetService["Service"]["delete"] = Effect.fn("BotPetService.delete")(
    function* (input) {
      const selfId = yield* getSelfEnvironmentId;
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* deleteBotPetPackFromDir(botPetsDir, input, selfId);
          yield* publishLocalState(result.snapshot, [result.manifest]);
          return result.manifest;
        }).pipe(Effect.provide(fsAndPathContext)),
      );
    },
  );

  const applyRemoteSync: BotPetService["Service"]["applyRemoteSync"] = Effect.fn(
    "BotPetService.applyRemoteSync",
  )(function* (payload, sourceEnvironmentId) {
    return yield* mutex.withPermits(1)(
      withBotPetsDirLock(
        botPetsDir,
        Effect.gen(function* () {
          const current = readCatalogSync(botPetsDir);
          const availableDigests = listAvailableDigestsSync(botPetsDir);

          // Validate and stage any inline packs included in the sync payload first.
          if (payload.packs !== undefined && payload.packs.length > 0) {
            for (const incomingPack of payload.packs) {
              const validated = yield* Effect.try({
                try: () =>
                  validateBotPetPackFrames(incomingPack.manifest.format, incomingPack.frames),
                catch: (cause) =>
                  toStorageError(
                    `Rejected invalid synced pet pack "${incomingPack.manifest.id}".`,
                    cause,
                  ),
              });
              if (validated.digest !== incomingPack.manifest.digest) {
                return yield* new BotPetError({
                  reason: "invalid",
                  message: `Digest mismatch for synced pet pack "${incomingPack.manifest.id}".`,
                });
              }
              yield* Effect.try({
                try: () =>
                  writeBlobFramesSync(
                    botPetsDir,
                    validated.digest,
                    incomingPack.manifest.format,
                    validated.decodedFrames,
                  ),
                catch: (cause) => toStorageError("Failed to store synced pet pack frames.", cause),
              });
              availableDigests.add(validated.digest);
            }
          }

          const merged = mergeBotPetManifests(current.packs, payload.manifests, availableDigests);
          const activeCount = merged.merged.filter((pack) => pack.deletedAt === null).length;
          if (activeCount > BOT_PET_MAX_PACKS) {
            return yield* new BotPetError({
              reason: "limit_reached",
              message: `Syncing exceeds the maximum of ${BOT_PET_MAX_PACKS} custom Bot pets.`,
            });
          }

          const nextSnapshot: BotPetCatalogSnapshot = { packs: [...merged.merged] };
          if (merged.changed.length > 0) {
            yield* fileSystem
              .makeDirectory(botPetsDir, { recursive: true })
              .pipe(
                Effect.mapError((cause) =>
                  toStorageError("Could not initialize bot-pets directory.", cause),
                ),
              );
            const encoded = yield* encodeCatalogJson(nextSnapshot).pipe(
              Effect.mapError((cause) =>
                toStorageError("Failed to encode bot-pets catalog.", cause),
              ),
            );
            yield* writeFileStringAtomically({
              filePath: NodePath.join(botPetsDir, CATALOG_FILE_NAME),
              contents: encoded,
            }).pipe(
              Effect.mapError((cause) =>
                toStorageError("Failed to write bot-pets catalog.", cause),
              ),
            );
            pruneOrphanedBlobsSync(botPetsDir, nextSnapshot.packs);
            yield* publishLocalState(nextSnapshot, merged.changed, sourceEnvironmentId);
          }

          return {
            changed: [...merged.changed],
            snapshot: nextSnapshot,
            missingPacks: [...merged.missingFromLocal],
          } satisfies BotPetSyncResult;
        }),
      ).pipe(Effect.provide(fsAndPathContext)),
    );
  });

  const changes: Stream.Stream<BotPetCatalogSnapshot> = Stream.unwrap(
    Effect.scoped(
      Effect.gen(function* () {
        // Subscribe before reading current snapshot so updates racing subscription are never missed.
        const updates = Stream.fromPubSub(snapshotPubSub);
        const current = yield* Ref.get(snapshotRef);
        return Stream.concat(Stream.make(current), updates);
      }),
    ),
  );

  const syncChanges: Stream.Stream<BotPetSyncDeltaEvent> = Stream.fromPubSub(syncDeltaPubSub);

  return BotPetService.of({
    snapshot,
    getPack,
    upsert,
    delete: remove,
    applyRemoteSync,
    changes,
    syncChanges,
  });
});

export const layer = Layer.effect(BotPetService, make);
