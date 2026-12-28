// oxlint-disable effecttsgo/node-builtin-import -- atomic blob directory publishing and symlink guards use node:fs directly, matching environmentTheme.ts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  BOT_PET_MAX_PACK_BYTES,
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
  type BotPetSpriteSheetLayout,
  type BotPetSyncPayload,
  type BotPetSyncResult,
  type BotPetUpsertInput,
  compareBotPetManifestVersion,
  type EnvironmentId,
  IsoDateTime,
  mergeBotPetManifests,
  parseBotPetTimestampMs,
  validateBotPetTimestampMs,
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
import {
  type BotPetBlobKey,
  computeBotPetFramesDigest,
  validateBotPetPackFrames,
  type ValidatedBotPetFrames,
} from "./botPetValidation.ts";

const CATALOG_FILE_NAME = ".catalog.json";
const BLOBS_DIR_NAME = "blobs";
const LOCK_FILE_NAME = ".t3-bot-pets.lock";
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
/** Retains a generous tombstone history (~100 KB worst-case) so long-offline peers do not resurrect deleted pets. */
const MAX_RETAINED_TOMBSTONES = 512;

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function sortBotPetManifests(packs: ReadonlyArray<BotPetPackManifest>): Array<BotPetPackManifest> {
  return [...packs].sort(
    (left, right) => compareStrings(left.name, right.name) || compareStrings(left.id, right.id),
  );
}

function retainBoundedTombstones(
  packs: ReadonlyArray<BotPetPackManifest>,
): Array<BotPetPackManifest> {
  const active: Array<BotPetPackManifest> = [];
  const tombstones: Array<BotPetPackManifest> = [];
  for (const pack of packs) {
    if (pack.deletedAt === null) active.push(pack);
    else tombstones.push(pack);
  }
  if (tombstones.length <= MAX_RETAINED_TOMBSTONES) {
    return sortBotPetManifests(packs);
  }
  const keptTombstones = [...tombstones]
    .sort((left, right) => compareBotPetManifestVersion(right, left))
    .slice(0, MAX_RETAINED_TOMBSTONES);
  return sortBotPetManifests([...active, ...keptTombstones]);
}

function statesEqual(
  left: ReadonlyArray<BotPetPackState>,
  right: ReadonlyArray<BotPetPackState>,
): boolean {
  return left.length === right.length && left.every((state, index) => state === right[index]);
}

function spriteLayoutsEqual(
  left: BotPetSpriteSheetLayout | undefined,
  right: BotPetSpriteSheetLayout | undefined,
): boolean {
  return (
    (left?.cols ?? null) === (right?.cols ?? null) && (left?.rows ?? null) === (right?.rows ?? null)
  );
}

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
  return format === "svg" ? "svg" : "webp";
}

function blobKeysForPack(
  format: BotPetPackFormat,
  expectedStates: ReadonlyArray<BotPetPackState>,
): ReadonlyArray<BotPetBlobKey> {
  return format === "spritesheet" ? ["idle", "sheet"] : expectedStates;
}

function toStorageError(message: string, cause?: unknown): BotPetError {
  if (isBotPetError(cause)) return cause;
  return new BotPetError({ reason: "storage", message });
}

function bumpIsoAfter(nowMs: number, existingIso: string): IsoDateTime {
  const existingMs = parseBotPetTimestampMs(existingIso);
  const nextMs = existingMs !== null && existingMs >= nowMs ? existingMs + 1 : nowMs;
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nextMs)));
}

function assertValidTimestamp(
  value: string,
  nowMs: number,
  label: string,
): Effect.Effect<number, BotPetError> {
  const parsed = validateBotPetTimestampMs(value, nowMs);
  if (parsed === null) {
    return Effect.fail(
      new BotPetError({
        reason: "invalid",
        message: `Invalid or out-of-range ${label} timestamp "${value}".`,
      }),
    );
  }
  return Effect.succeed(parsed);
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

function listAvailableDigestsSync(
  botPetsDir: string,
  options?: {
    readonly strict?: boolean | undefined;
    readonly expectNonEmpty?: boolean | undefined;
  },
): Set<string> {
  const strict = options?.strict === true;
  const blobsDir = NodePath.join(botPetsDir, BLOBS_DIR_NAME);
  const digests = new Set<string>();
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(blobsDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      if (strict && options?.expectNonEmpty === true) {
        throw new BotPetError({
          reason: "storage",
          message:
            "Bot-pets blobs directory is missing while active custom pets exist in the catalog.",
        });
      }
      return digests;
    }
    if (strict) {
      throw new BotPetError({
        reason: "storage",
        message: `Could not enumerate bot-pets blobs directory: ${String(error)}`,
      });
    }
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

export function readCatalogSync(
  botPetsDir: string,
  options?: { readonly strict?: boolean | undefined },
): BotPetCatalogSnapshot {
  const strict = options?.strict === true;
  const catalogPath = NodePath.join(botPetsDir, CATALOG_FILE_NAME);
  let fd: number;
  try {
    if (
      NodeFS.constants.O_NOFOLLOW === undefined &&
      NodeFS.lstatSync(catalogPath).isSymbolicLink()
    ) {
      if (strict) {
        throw new BotPetError({
          reason: "storage",
          message: "Bot pets catalog path must not be a symbolic link.",
        });
      }
      return { packs: [] };
    }
    fd = NodeFS.openSync(
      catalogPath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isBotPetError(error)) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { packs: [] };
    }
    if (strict) {
      throw new BotPetError({
        reason: "storage",
        message: `Could not open bot-pets catalog: ${String(error)}`,
      });
    }
    return { packs: [] };
  }

  let rawBytes: Uint8Array;
  try {
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CATALOG_BYTES) {
      if (strict) {
        throw new BotPetError({
          reason: "storage",
          message: `Bot-pets catalog is unreadable or exceeds ${MAX_CATALOG_BYTES} bytes.`,
        });
      }
      return { packs: [] };
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    rawBytes = new Uint8Array(buffer.buffer, buffer.byteOffset, offset);
  } catch (error) {
    if (isBotPetError(error)) throw error;
    if (strict) {
      throw new BotPetError({
        reason: "storage",
        message: `Failed to read bot-pets catalog: ${String(error)}`,
      });
    }
    return { packs: [] };
  } finally {
    NodeFS.closeSync(fd);
  }

  const text = new TextDecoder().decode(rawBytes);
  const decoded = decodeCatalogJsonExit(text);
  if (decoded._tag === "Failure") {
    if (strict) {
      throw new BotPetError({
        reason: "storage",
        message: "Bot-pets catalog JSON is corrupt; refusing to overwrite existing pets.",
      });
    }
    return { packs: [] };
  }
  const hasActivePacks = decoded.value.packs.some((pack) => pack.deletedAt === null);
  const digests = listAvailableDigestsSync(botPetsDir, {
    strict,
    expectNonEmpty: hasActivePacks,
  });
  const validPacks = decoded.value.packs.filter(
    (pack) => pack.deletedAt !== null || digests.has(pack.digest),
  );
  return { packs: validPacks };
}

function readBlobDecodedFramesSync(
  botPetsDir: string,
  digest: BotPetDigest,
  format: BotPetPackFormat,
  expectedKeys: ReadonlyArray<BotPetBlobKey>,
): { readonly frames: Map<BotPetBlobKey, Uint8Array>; readonly totalBytes: number } | null {
  const dir = NodePath.join(botPetsDir, BLOBS_DIR_NAME, digest);
  const ext = frameExtension(format);
  const frames = new Map<BotPetBlobKey, Uint8Array>();
  let totalBytes = 0;
  for (const key of expectedKeys) {
    const bytes = readFileGuardedBytes(NodePath.join(dir, `${key}.${ext}`), BOT_PET_MAX_PACK_BYTES);
    if (bytes === null) return null;
    frames.set(key, bytes);
    totalBytes += bytes.byteLength;
  }
  return { frames, totalBytes };
}

function blobDirMatchesManifestSync(botPetsDir: string, manifest: BotPetPackManifest): boolean {
  if (manifest.format === "spritesheet" && manifest.spriteLayout === undefined) {
    return false;
  }
  const loaded = readBlobDecodedFramesSync(
    botPetsDir,
    manifest.digest,
    manifest.format,
    blobKeysForPack(manifest.format, manifest.states),
  );
  if (loaded === null || loaded.totalBytes !== manifest.sizeBytes) return false;
  return computeBotPetFramesDigest(manifest.format, loaded.frames) === manifest.digest;
}

function existingBlobDirMatchesFramesSync(
  botPetsDir: string,
  digest: BotPetDigest,
  format: BotPetPackFormat,
  decodedFrames: ReadonlyMap<BotPetBlobKey, Uint8Array>,
): boolean {
  const expectedKeys = [...decodedFrames.keys()];
  const loaded = readBlobDecodedFramesSync(botPetsDir, digest, format, expectedKeys);
  if (loaded === null) return false;
  return computeBotPetFramesDigest(format, loaded.frames) === digest;
}

function writeBlobFramesSync(
  botPetsDir: string,
  digest: BotPetDigest,
  format: BotPetPackFormat,
  decodedFrames: ReadonlyMap<BotPetBlobKey, Uint8Array>,
): void {
  const blobsDir = NodePath.join(botPetsDir, BLOBS_DIR_NAME);
  const targetDir = NodePath.join(blobsDir, digest);
  if (
    NodeFS.existsSync(targetDir) &&
    existingBlobDirMatchesFramesSync(botPetsDir, digest, format, decodedFrames)
  ) {
    return;
  }
  NodeFS.mkdirSync(blobsDir, { recursive: true });
  const suffix = NodeCrypto.randomUUID().slice(0, 8);
  const stageDir = NodePath.join(blobsDir, `.tmp-${digest.slice(0, 12)}-${suffix}`);
  const corruptBackupDir = NodePath.join(blobsDir, `.corrupt-${digest.slice(0, 12)}-${suffix}`);
  NodeFS.mkdirSync(stageDir, { recursive: true });
  const ext = frameExtension(format);
  let movedCorrupt = false;
  try {
    for (const [state, bytes] of decodedFrames) {
      NodeFS.writeFileSync(NodePath.join(stageDir, `${state}.${ext}`), bytes);
    }
    if (NodeFS.existsSync(targetDir)) {
      // Replace a corrupted/incomplete digest directory atomically instead of skipping write.
      NodeFS.renameSync(targetDir, corruptBackupDir);
      movedCorrupt = true;
    }
    try {
      NodeFS.renameSync(stageDir, targetDir);
    } catch {
      if (!NodeFS.existsSync(targetDir)) {
        if (movedCorrupt && NodeFS.existsSync(corruptBackupDir)) {
          try {
            NodeFS.renameSync(corruptBackupDir, targetDir);
          } catch {
            // Best-effort rollback.
          }
        }
        throw new BotPetError({
          reason: "storage",
          message: "Failed to commit custom pet blob directory.",
        });
      }
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    }
    if (movedCorrupt) {
      NodeFS.rmSync(corruptBackupDir, { recursive: true, force: true });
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
  expectedStates?: ReadonlyArray<BotPetPackState>,
): BotPetPackFrames | null {
  const dir = NodePath.join(botPetsDir, BLOBS_DIR_NAME, digest);
  const ext = frameExtension(format);
  const encoded = new Map<BotPetBlobKey, string>();
  const keysToRead = blobKeysForPack(format, expectedStates ?? BOT_PET_PACK_STATES);
  for (const key of keysToRead) {
    const filePath = NodePath.join(dir, `${key}.${ext}`);
    const bytes = readFileGuardedBytes(filePath, BOT_PET_MAX_PACK_BYTES);
    if (bytes === null) {
      if (expectedStates !== undefined || format === "spritesheet") return null;
      continue;
    }
    encoded.set(key, Buffer.from(bytes).toString("base64"));
  }
  const idle = encoded.get("idle");
  if (idle === undefined) return null;
  if (format === "spritesheet") {
    const sheet = encoded.get("sheet");
    if (sheet === undefined) return null;
    return { idle, sheet };
  }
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

  const serverNowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const effectiveNowMs =
    input.updatedAt !== undefined
      ? yield* assertValidTimestamp(input.updatedAt, serverNowMs, "updatedAt")
      : serverNowMs;
  const nowIso = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(effectiveNowMs)));

  return yield* withBotPetsDirLock(
    botPetsDir,
    Effect.gen(function* () {
      const current = yield* Effect.try({
        try: () => readCatalogSync(botPetsDir, { strict: true }),
        catch: (cause) => toStorageError("Failed to read bot-pets catalog.", cause),
      });
      const existing = current.packs.find((pack) => pack.id === input.id);
      if (input.createOnly === true && existing !== undefined && existing.deletedAt === null) {
        return yield* new BotPetError({
          reason: "conflict",
          message: `A custom pet with id "${input.id}" already exists. Choose another ID or edit the existing pet.`,
        });
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        (existing === undefined ||
          existing.deletedAt !== null ||
          existing.updatedAt !== input.expectedUpdatedAt)
      ) {
        return yield* new BotPetError({
          reason: "conflict",
          message: `Custom pet "${input.id}" was modified on another device. Reload and try again.`,
        });
      }
      if (
        input.expectedDigest !== undefined &&
        (existing === undefined ||
          existing.deletedAt !== null ||
          existing.digest !== input.expectedDigest)
      ) {
        return yield* new BotPetError({
          reason: "conflict",
          message: `Custom pet "${input.id}" frames changed on another device. Reload and try again.`,
        });
      }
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
        updatedAt:
          existing !== undefined ? bumpIsoAfter(effectiveNowMs, existing.updatedAt) : nowIso,
        deletedAt: null,
        ...(updatedByEnvironmentId !== undefined ? { updatedByEnvironmentId } : {}),
        ...(validated.spriteLayout !== undefined ? { spriteLayout: validated.spriteLayout } : {}),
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

      const nextPacks = retainBoundedTombstones([
        ...current.packs.filter((pack) => pack.id !== manifest.id),
        manifest,
      ]);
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
  const serverNowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const effectiveNowMs =
    input.updatedAt !== undefined
      ? yield* assertValidTimestamp(input.updatedAt, serverNowMs, "updatedAt")
      : serverNowMs;

  return yield* withBotPetsDirLock(
    botPetsDir,
    Effect.gen(function* () {
      const current = yield* Effect.try({
        try: () => readCatalogSync(botPetsDir, { strict: true }),
        catch: (cause) => toStorageError("Failed to read bot-pets catalog.", cause),
      });
      const existing = current.packs.find((pack) => pack.id === input.id);
      if (existing === undefined) {
        return yield* new BotPetError({
          reason: "not_found",
          message: `Custom pet "${input.id}" was not found.`,
        });
      }

      const bumpedAt = bumpIsoAfter(effectiveNowMs, existing.updatedAt);
      const tombstone: BotPetPackManifest = {
        ...existing,
        updatedAt: bumpedAt,
        deletedAt: bumpedAt,
        ...(updatedByEnvironmentId !== undefined ? { updatedByEnvironmentId } : {}),
      };

      const nextPacks = retainBoundedTombstones([
        ...current.packs.filter((pack) => pack.id !== tombstone.id),
        tombstone,
      ]);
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
        const disk = yield* Effect.try({
          try: () => readCatalogSync(botPetsDir, { strict: true }),
          catch: (cause) => toStorageError("Failed to reload bot-pets catalog from disk.", cause),
        });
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
  yield* watchDirectoryPath(botPetsDir, watchDirectory(botPetsDir), Effect.succeed(false)).pipe(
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
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const resolveFromSnapshot = (snap: BotPetCatalogSnapshot): BotPetPackData | null => {
            const manifest = snap.packs.find(
              (pack) =>
                pack.id === input.id &&
                pack.deletedAt === null &&
                (input.digest === undefined || pack.digest === input.digest),
            );
            if (manifest === undefined) return null;
            if (!blobDirMatchesManifestSync(botPetsDir, manifest)) return null;
            const frames = readBlobFramesSync(
              botPetsDir,
              manifest.digest,
              manifest.format,
              manifest.states,
            );
            if (frames === null) return null;
            return { manifest, frames } satisfies BotPetPackData;
          };

          const current = yield* Ref.get(snapshotRef);
          const hit = resolveFromSnapshot(current);
          if (hit !== null) return hit;

          // Reload once from disk in case an external CLI update raced ahead of the watcher.
          const disk = readCatalogSync(botPetsDir, { strict: false });
          if (!snapshotsEqual(current, disk)) {
            yield* publishLocalState(disk, []);
          }
          const refreshedHit = resolveFromSnapshot(disk);
          if (refreshedHit !== null) return refreshedHit;

          return yield* new BotPetError({
            reason: "not_found",
            message: `Custom pet pack "${input.id}" was not found or its frames are missing.`,
          });
        }),
      );
    },
  );

  const upsert: BotPetService["Service"]["upsert"] = Effect.fn("BotPetService.upsert")(
    function* (input) {
      const selfId = yield* getSelfEnvironmentId;
      // Normal client upserts always stamp server time so skewed clients cannot poison LWW ordering.
      const { updatedAt: _ignoredUpdatedAt, ...serverTimedInput } = input;
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* publishBotPetPackToDir(botPetsDir, serverTimedInput, selfId);
          yield* publishLocalState(result.snapshot, [result.manifest]);
          return result.manifest;
        }).pipe(Effect.provide(fsAndPathContext)),
      );
    },
  );

  const remove: BotPetService["Service"]["delete"] = Effect.fn("BotPetService.delete")(
    function* (input) {
      const selfId = yield* getSelfEnvironmentId;
      const { updatedAt: _ignoredUpdatedAt, ...serverTimedInput } = input;
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* deleteBotPetPackFromDir(botPetsDir, serverTimedInput, selfId);
          yield* publishLocalState(result.snapshot, [result.manifest]);
          return result.manifest;
        }).pipe(Effect.provide(fsAndPathContext)),
      );
    },
  );

  const applyRemoteSync: BotPetService["Service"]["applyRemoteSync"] = Effect.fn(
    "BotPetService.applyRemoteSync",
  )(function* (payload, sourceEnvironmentId) {
    const serverNowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const candidate of payload.manifests) {
      yield* assertValidTimestamp(candidate.updatedAt, serverNowMs, "manifest.updatedAt");
      if (candidate.deletedAt !== null) {
        yield* assertValidTimestamp(candidate.deletedAt, serverNowMs, "manifest.deletedAt");
      }
    }
    if (payload.packs !== undefined) {
      for (const incomingPack of payload.packs) {
        yield* assertValidTimestamp(
          incomingPack.manifest.updatedAt,
          serverNowMs,
          "pack.manifest.updatedAt",
        );
        if (incomingPack.manifest.deletedAt !== null) {
          yield* assertValidTimestamp(
            incomingPack.manifest.deletedAt,
            serverNowMs,
            "pack.manifest.deletedAt",
          );
        }
      }
    }

    return yield* mutex.withPermits(1)(
      withBotPetsDirLock(
        botPetsDir,
        Effect.gen(function* () {
          const current = yield* Effect.try({
            try: () => readCatalogSync(botPetsDir, { strict: true }),
            catch: (cause) => toStorageError("Failed to read bot-pets catalog.", cause),
          });
          const diskDigests = yield* Effect.try({
            try: () =>
              listAvailableDigestsSync(botPetsDir, {
                strict: true,
                expectNonEmpty: current.packs.some((pack) => pack.deletedAt === null),
              }),
            catch: (cause) => toStorageError("Failed to enumerate bot-pets blobs.", cause),
          });
          const validatedIncomingByDigest = new Map<
            BotPetDigest,
            { readonly format: BotPetPackFormat; readonly validated: ValidatedBotPetFrames }
          >();

          // Validate inline packs in memory first so rejected/stale payloads never write orphaned blobs.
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
              if (
                validated.digest !== incomingPack.manifest.digest ||
                validated.sizeBytes !== incomingPack.manifest.sizeBytes ||
                !statesEqual(validated.states, incomingPack.manifest.states) ||
                !spriteLayoutsEqual(validated.spriteLayout, incomingPack.manifest.spriteLayout)
              ) {
                return yield* new BotPetError({
                  reason: "invalid",
                  message: `Manifest metadata mismatch for synced pet pack "${incomingPack.manifest.id}".`,
                });
              }
              validatedIncomingByDigest.set(validated.digest, {
                format: incomingPack.manifest.format,
                validated,
              });
            }
          }

          // Verify every active remote manifest matches either its validated inline pack or a
          // hash-verified on-disk blob. Corrupt or incomplete local blobs are omitted here so
          // mergeBotPetManifests requests them in `missingFromLocal` and self-heals on retry.
          const verifiedAvailableDigests = new Set<string>();
          for (const candidate of payload.manifests) {
            if (candidate.deletedAt !== null) continue;
            const inline = validatedIncomingByDigest.get(candidate.digest);
            if (inline !== undefined) {
              if (
                inline.format !== candidate.format ||
                inline.validated.sizeBytes !== candidate.sizeBytes ||
                !statesEqual(inline.validated.states, candidate.states) ||
                !spriteLayoutsEqual(inline.validated.spriteLayout, candidate.spriteLayout)
              ) {
                return yield* new BotPetError({
                  reason: "invalid",
                  message: `Manifest metadata mismatch for "${candidate.id}" (${candidate.digest}).`,
                });
              }
              verifiedAvailableDigests.add(candidate.digest);
              continue;
            }
            if (
              diskDigests.has(candidate.digest) &&
              blobDirMatchesManifestSync(botPetsDir, candidate)
            ) {
              verifiedAvailableDigests.add(candidate.digest);
            }
          }

          const merged = mergeBotPetManifests(
            current.packs,
            payload.manifests,
            verifiedAvailableDigests,
          );
          const activeCount = merged.merged.filter((pack) => pack.deletedAt === null).length;
          if (activeCount > BOT_PET_MAX_PACKS) {
            return yield* new BotPetError({
              reason: "limit_reached",
              message: `Syncing exceeds the maximum of ${BOT_PET_MAX_PACKS} custom Bot pets.`,
            });
          }

          // Self-heal same-version active pets whose on-disk blob directory was corrupted or truncated.
          const currentById = new Map(current.packs.map((pack) => [pack.id, pack]));
          const repairMissingPacks: Array<{
            readonly id: BotPetPackManifest["id"];
            readonly digest: BotPetDigest;
          }> = [];
          const missingKeys = new Set(
            merged.missingFromLocal.map((ref) => `${ref.id}:${ref.digest}`),
          );
          const digestsToHeal = new Set<BotPetDigest>();
          for (const candidate of payload.manifests) {
            if (candidate.deletedAt !== null) continue;
            const existing = currentById.get(candidate.id);
            if (
              existing === undefined ||
              existing.deletedAt !== null ||
              existing.digest !== candidate.digest ||
              compareBotPetManifestVersion(candidate, existing) !== 0
            ) {
              continue;
            }
            if (blobDirMatchesManifestSync(botPetsDir, candidate)) continue;
            if (validatedIncomingByDigest.has(candidate.digest)) {
              digestsToHeal.add(candidate.digest);
            } else {
              const key = `${candidate.id}:${candidate.digest}`;
              if (!missingKeys.has(key)) {
                missingKeys.add(key);
                repairMissingPacks.push({ id: candidate.id, digest: candidate.digest });
              }
            }
          }

          for (const digest of digestsToHeal) {
            const entry = validatedIncomingByDigest.get(digest);
            if (entry === undefined) continue;
            yield* Effect.try({
              try: () =>
                writeBlobFramesSync(
                  botPetsDir,
                  digest,
                  entry.format,
                  entry.validated.decodedFrames,
                ),
              catch: (cause) => toStorageError("Failed to repair synced pet pack frames.", cause),
            });
          }

          const nextPacks = retainBoundedTombstones(merged.merged);
          const nextSnapshot: BotPetCatalogSnapshot = { packs: nextPacks };
          if (merged.changed.length > 0) {
            const winningDigests = new Set(
              nextPacks.filter((pack) => pack.deletedAt === null).map((pack) => pack.digest),
            );
            for (const [digest, entry] of validatedIncomingByDigest) {
              if (!winningDigests.has(digest) || digestsToHeal.has(digest)) continue;
              yield* Effect.try({
                try: () =>
                  writeBlobFramesSync(
                    botPetsDir,
                    digest,
                    entry.format,
                    entry.validated.decodedFrames,
                  ),
                catch: (cause) => toStorageError("Failed to store synced pet pack frames.", cause),
              });
            }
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
            yield* publishLocalState(nextSnapshot, merged.changed, sourceEnvironmentId);
          }
          pruneOrphanedBlobsSync(botPetsDir, nextSnapshot.packs);

          return {
            changed: [...merged.changed],
            snapshot: nextSnapshot,
            missingPacks: [...merged.missingFromLocal, ...repairMissingPacks],
          } satisfies BotPetSyncResult;
        }),
      ).pipe(Effect.provide(fsAndPathContext)),
    );
  });

  const changes: Stream.Stream<BotPetCatalogSnapshot> = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading current snapshot so updates racing subscription are never missed.
      const subscription = yield* PubSub.subscribe(snapshotPubSub);
      const current = yield* Ref.get(snapshotRef);
      return Stream.concat(Stream.succeed(current), Stream.fromSubscription(subscription));
    }),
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
