import {
  type BotPetPackData,
  type BotPetPackManifest,
  type BotPetSyncPayload,
  EnvironmentHttpApi,
  type EnvironmentId,
  mergeBotPetManifests,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_SYNC_SOURCE_HEADER } from "../peer/http.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as BotPetService from "./BotPetService.ts";

const PeerBotPetSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const PEER_BOT_PET_SYNC_TIMEOUT = Duration.seconds(20);
const PEER_BOT_PET_SYNC_RETRY_DELAYS = [
  Duration.seconds(3),
  Duration.seconds(10),
  Duration.seconds(30),
] as const;

const extractHttpStatus = (record: {
  readonly status?: unknown;
  readonly response?: { readonly status?: unknown } | undefined;
  readonly reason?: { readonly response?: { readonly status?: unknown } | undefined } | undefined;
}): number | null => {
  if (typeof record.status === "number") return record.status;
  if (typeof record.response?.status === "number") return record.response.status;
  if (typeof record.reason?.response?.status === "number") return record.reason.response.status;
  return null;
};

const isNonRetryablePeerRejection = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const record = err as {
    readonly _tag?: unknown;
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown } | undefined;
    readonly reason?: { readonly response?: { readonly status?: unknown } | undefined } | undefined;
  };
  if (
    record._tag === "EnvironmentHttpForbiddenError" ||
    record._tag === "EnvironmentHttpUnauthorizedError" ||
    record._tag === "EnvironmentHttpBadRequestError" ||
    record._tag === "EnvironmentHttpConflictError"
  ) {
    return true;
  }
  const status = extractHttpStatus(record);
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

const isUnsupportedPeerRoute = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const record = err as {
    readonly _tag?: unknown;
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown } | undefined;
    readonly reason?: { readonly response?: { readonly status?: unknown } | undefined } | undefined;
  };
  if (record._tag === "EnvironmentHttpNotFoundError") return true;
  const status = extractHttpStatus(record);
  return status === 404 || status === 405 || status === 501;
};

export class BotPetSync extends Context.Service<
  BotPetSync,
  {
    readonly syncWithPeer: (peerEnvironmentId: EnvironmentId) => Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/botPets/BotPetSync") {}

const make = Effect.gen(function* () {
  const botPetService = yield* BotPetService.BotPetService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const httpClient = yield* PeerLinks.peerHttpClient;

  const syncWithPeerOutcome = Effect.fn("BotPetSync.syncWithPeerOutcome")(function* (
    peerEnvironmentId: EnvironmentId,
  ): Effect.fn.Return<"synced" | "skipped" | "rejected" | "failed"> {
    if (peerLinks.disabled !== undefined) {
      return "skipped";
    }
    let peerSupportsBotPets: boolean | undefined;
    return yield* Effect.gen(function* () {
      const [resolved, self] = yield* Effect.all([
        peerLinks.resolve(peerEnvironmentId),
        environment.getDescriptor,
      ]);
      if (resolved.link !== undefined && resolved.link.access !== "full-access") {
        return "skipped" as const;
      }
      peerSupportsBotPets = resolved.capabilities?.botPets;
      if (resolved.capabilities !== undefined && resolved.capabilities.botPets !== true) {
        return "skipped" as const;
      }
      const peerSupportsSpritesheet = resolved.capabilities?.botPetSpritesheet === true;
      const filterCompatibleManifests = (manifests: ReadonlyArray<BotPetPackManifest>) =>
        peerSupportsSpritesheet
          ? manifests
          : manifests.filter((pack) => pack.format !== "spritesheet");

      const localSnapshot = yield* botPetService.snapshot;
      const authHeaders = {
        ...PeerLinks.peerAuthHeaders(resolved),
        [PEER_SYNC_SOURCE_HEADER]: self.environmentId,
      };
      const client = yield* HttpApiClient.make(PeerBotPetSyncApi, {
        baseUrl: resolved.url,
        transformClient: HttpClient.mapRequest((request) =>
          HttpClientRequest.setHeaders(request, authHeaders),
        ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

      const response = yield* client.peerLink
        .botPetsSync({
          headers: {},
          payload: { manifests: [...filterCompatibleManifests(localSnapshot.packs)] },
        })
        .pipe(Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT));

      let peerSnapshot = response.snapshot;

      // Push missing packs one pack per POST to stay safely below the 1 MiB HTTP body limit.
      const pushSinglePack = (pack: BotPetPackData) =>
        client.peerLink
          .botPetsSync({
            headers: {},
            payload: {
              manifests: [pack.manifest],
              packs: [pack],
            } satisfies BotPetSyncPayload,
          })
          .pipe(
            Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT),
            Effect.tap((pushed) =>
              Effect.sync(() => {
                peerSnapshot = pushed.snapshot;
              }),
            ),
          );

      for (const ref of response.missingPacks) {
        const pack = yield* botPetService
          .getPack({ id: ref.id, digest: ref.digest })
          .pipe(Effect.orElseSucceed(() => null));
        if (pack !== null && (peerSupportsSpritesheet || pack.manifest.format !== "spritesheet")) {
          yield* pushSinglePack(pack);
        }
      }

      // Apply peer's catalog locally and fetch any missing digests incrementally.
      let hadRetryableDownloadFailure = false;
      if (peerSnapshot.packs.length > 0) {
        const localApplied = yield* botPetService.applyRemoteSync(
          { manifests: peerSnapshot.packs },
          peerEnvironmentId,
        );
        if (localApplied.missingPacks.length > 0) {
          const downloaded: Array<BotPetPackData> = [];
          for (const ref of localApplied.missingPacks) {
            const fetched = yield* client.peerLink
              .botPetsPack({
                headers: {},
                params: { petId: ref.id, digest: ref.digest },
              })
              .pipe(
                Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT),
                Effect.catchCause((cause) => {
                  // A 404 usually means the peer updated or deleted this pack mid-sync; retryable
                  // transport/timeout/5xx errors must trigger scheduler backoff instead of being swallowed.
                  if (!isUnsupportedPeerRoute(cause)) {
                    hadRetryableDownloadFailure = true;
                  }
                  return Effect.logDebug("Peer bot-pet pack download failed", {
                    peerEnvironmentId,
                    petId: ref.id,
                    digest: ref.digest,
                    cause,
                  }).pipe(Effect.as(null));
                }),
              );
            if (fetched !== null) downloaded.push(fetched);
          }
          if (downloaded.length > 0) {
            yield* botPetService.applyRemoteSync(
              {
                manifests: downloaded.map((pack) => pack.manifest),
                packs: downloaded,
              },
              peerEnvironmentId,
            );
          }
        }
      }

      // Diff against the updated peer snapshot in case local writes raced with the initial round.
      const localAfter = yield* botPetService.snapshot;
      const peerDigests = new Set(
        peerSnapshot.packs.filter((pack) => pack.deletedAt === null).map((pack) => pack.digest),
      );
      const peerDiff = mergeBotPetManifests(
        peerSnapshot.packs,
        filterCompatibleManifests(localAfter.packs),
        peerDigests,
      );
      if (peerDiff.changed.length > 0) {
        const pushed = yield* client.peerLink
          .botPetsSync({
            headers: {},
            payload: { manifests: [...peerDiff.changed] },
          })
          .pipe(Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT));
        peerSnapshot = pushed.snapshot;
      }
      for (const ref of peerDiff.missingFromLocal) {
        const pack = yield* botPetService
          .getPack({ id: ref.id, digest: ref.digest })
          .pipe(Effect.orElseSucceed(() => null));
        if (pack !== null && (peerSupportsSpritesheet || pack.manifest.format !== "spritesheet")) {
          yield* pushSinglePack(pack);
        }
      }

      return hadRetryableDownloadFailure ? ("failed" as const) : ("synced" as const);
    }).pipe(
      Effect.catchCause((cause) => {
        if (peerSupportsBotPets !== true && isUnsupportedPeerRoute(cause)) {
          return Effect.logDebug("Peer does not support bot-pet sync route yet; skipping", {
            peerEnvironmentId,
          }).pipe(Effect.as("skipped" as const));
        }
        if (isNonRetryablePeerRejection(cause)) {
          return Effect.logDebug("Peer bot-pet sync rejected by peer", {
            peerEnvironmentId,
            cause,
          }).pipe(Effect.as("rejected" as const));
        }
        return Effect.logDebug("Peer bot-pet sync failed", { peerEnvironmentId, cause }).pipe(
          Effect.as("failed" as const),
        );
      }),
    );
  });

  const syncWithPeer: BotPetSync["Service"]["syncWithPeer"] = (peerEnvironmentId) =>
    syncWithPeerOutcome(peerEnvironmentId).pipe(Effect.asVoid);

  const start: BotPetSync["Service"]["start"] = Effect.gen(function* () {
    if (peerLinks.disabled !== undefined) return;
    const scope = yield* Effect.scope;
    const inFlightPeers = new Set<EnvironmentId>();
    const dirtyPeers = new Set<EnvironmentId>();
    const retryAttemptByPeer = new Map<EnvironmentId, number>();

    const schedulePeerSync = Effect.fn("BotPetSync.schedulePeerSync")(function* (
      peerEnvironmentId: EnvironmentId,
      resetRetries: boolean,
    ) {
      if (peerLinks.disabled !== undefined) return;
      if (resetRetries) {
        retryAttemptByPeer.delete(peerEnvironmentId);
      }
      if (inFlightPeers.has(peerEnvironmentId)) {
        dirtyPeers.add(peerEnvironmentId);
        return;
      }
      inFlightPeers.add(peerEnvironmentId);
      yield* Effect.gen(function* () {
        try {
          while (true) {
            dirtyPeers.delete(peerEnvironmentId);
            const outcome = yield* syncWithPeerOutcome(peerEnvironmentId);
            if (outcome === "synced" || outcome === "skipped" || outcome === "rejected") {
              retryAttemptByPeer.delete(peerEnvironmentId);
              if (!dirtyPeers.has(peerEnvironmentId)) break;
              continue;
            }
            const attempt = retryAttemptByPeer.get(peerEnvironmentId) ?? 0;
            const delay = PEER_BOT_PET_SYNC_RETRY_DELAYS[attempt];
            if (delay === undefined) {
              retryAttemptByPeer.delete(peerEnvironmentId);
              break;
            }
            retryAttemptByPeer.set(peerEnvironmentId, attempt + 1);
            yield* Effect.sleep(delay);
          }
        } finally {
          inFlightPeers.delete(peerEnvironmentId);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer bot-pet sync worker stopped", { peerEnvironmentId, cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

    const scheduleGossip = Effect.fn("BotPetSync.scheduleGossip")(function* (
      changedManifests: ReadonlyArray<BotPetPackManifest>,
      excludeEnvironmentId?: EnvironmentId,
    ) {
      if (changedManifests.length === 0 || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      for (const peer of peers) {
        if (peer.environmentId === excludeEnvironmentId) continue;
        yield* schedulePeerSync(peer.environmentId, false);
      }
    });

    yield* botPetService.syncChanges.pipe(
      Stream.runForEach((event) => scheduleGossip(event.changed, event.sourcePeerEnvironmentId)),
      Effect.catchCause((cause) =>
        Effect.logDebug("Bot-pet sync gossip stream stopped", { cause }),
      ),
      Effect.forkScoped,
    );
    if (peerLinks.linkEvents !== undefined) {
      yield* peerLinks.linkEvents.pipe(
        Stream.runForEach((peerEnvironmentId) => schedulePeerSync(peerEnvironmentId, true)),
        Effect.catchCause((cause) =>
          Effect.logDebug("Bot-pet sync link stream stopped", { cause }),
        ),
        Effect.forkScoped,
      );
    }
    yield* peerLinks.names.pipe(
      Effect.flatMap((peers) =>
        Effect.forEach(peers, (peer) => schedulePeerSync(peer.environmentId, true), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
      Effect.catchCause((cause) => Effect.logDebug("Initial peer bot-pet sync failed", { cause })),
      Effect.forkScoped,
    );
  });

  return BotPetSync.of({
    syncWithPeer,
    start,
  });
});

export const layer = Layer.effect(BotPetSync, make);
