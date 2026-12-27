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

const isAuthorizationRejection = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const tag = (err as { readonly _tag?: unknown })._tag;
  return tag === "EnvironmentHttpForbiddenError" || tag === "EnvironmentHttpUnauthorizedError";
};

const isUnsupportedPeerRoute = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const record = err as {
    readonly _tag?: unknown;
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown } | undefined;
  };
  if (record._tag === "EnvironmentHttpNotFoundError") return true;
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.response?.status === "number"
        ? record.response.status
        : null;
  return status === 404 || status === 405 || status === 501;
};

export class BotPetSync extends Context.Service<
  BotPetSync,
  {
    readonly syncWithPeer: (
      peerEnvironmentId: EnvironmentId,
      changedManifests?: ReadonlyArray<BotPetPackManifest>,
    ) => Effect.Effect<void>;
    readonly gossip: (
      changedManifests: ReadonlyArray<BotPetPackManifest>,
      excludeEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<void>;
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
    changedManifests: ReadonlyArray<BotPetPackManifest> | undefined,
    allowFollowUp: boolean,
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

      const localSnapshot = yield* botPetService.snapshot;
      const outboundManifests = changedManifests ?? localSnapshot.packs;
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
          payload: { manifests: [...outboundManifests] },
        })
        .pipe(Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT));

      // Push any packs the peer reported as missing digests.
      if (response.missingPacks.length > 0) {
        const packsToPush: Array<BotPetPackData> = [];
        for (const ref of response.missingPacks) {
          const pack = yield* botPetService
            .getPack({ id: ref.id, digest: ref.digest })
            .pipe(Effect.orElseSucceed(() => null));
          if (pack !== null) packsToPush.push(pack);
        }
        if (packsToPush.length > 0) {
          const pushPayload: BotPetSyncPayload = {
            manifests: packsToPush.map((pack) => pack.manifest),
            packs: packsToPush,
          };
          yield* client.peerLink
            .botPetsSync({
              headers: {},
              payload: pushPayload,
            })
            .pipe(Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT));
        }
      }

      // Apply peer's catalog locally and fetch any missing digests incrementally.
      if (response.snapshot.packs.length > 0) {
        const localApplied = yield* botPetService.applyRemoteSync(
          { manifests: response.snapshot.packs },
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
                Effect.orElseSucceed(() => null),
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

      // If we had local updates the peer didn't see during a manifest-only round, push once.
      if (allowFollowUp) {
        const localAfter = yield* botPetService.snapshot;
        const peerDigests = new Set(
          response.snapshot.packs
            .filter((pack) => pack.deletedAt === null)
            .map((pack) => pack.digest),
        );
        const peerDiff = mergeBotPetManifests(
          response.snapshot.packs,
          localAfter.packs,
          peerDigests,
        );
        if (peerDiff.changed.length > 0 || peerDiff.missingFromLocal.length > 0) {
          const packsToPush: Array<BotPetPackData> = [];
          for (const ref of peerDiff.missingFromLocal) {
            const pack = yield* botPetService
              .getPack({ id: ref.id, digest: ref.digest })
              .pipe(Effect.orElseSucceed(() => null));
            if (pack !== null) packsToPush.push(pack);
          }
          const followUpManifests = [
            ...peerDiff.changed,
            ...packsToPush.map((pack) => pack.manifest),
          ];
          if (followUpManifests.length > 0) {
            yield* client.peerLink
              .botPetsSync({
                headers: {},
                payload: {
                  manifests: followUpManifests,
                  ...(packsToPush.length > 0 ? { packs: packsToPush } : {}),
                },
              })
              .pipe(Effect.timeout(PEER_BOT_PET_SYNC_TIMEOUT));
          }
        }
      }

      return "synced" as const;
    }).pipe(
      Effect.catchCause((cause) => {
        if (isAuthorizationRejection(cause)) {
          return Effect.logDebug("Peer bot-pet sync refused by authorization/policy", {
            peerEnvironmentId,
            cause,
          }).pipe(Effect.as("rejected" as const));
        }
        if (peerSupportsBotPets !== true && isUnsupportedPeerRoute(cause)) {
          return Effect.logDebug("Peer does not support bot-pet sync route yet; skipping", {
            peerEnvironmentId,
          }).pipe(Effect.as("skipped" as const));
        }
        return Effect.logDebug("Peer bot-pet sync failed", { peerEnvironmentId, cause }).pipe(
          Effect.as("failed" as const),
        );
      }),
    );
  });

  const syncWithPeer: BotPetSync["Service"]["syncWithPeer"] = (
    peerEnvironmentId,
    changedManifests,
  ) => syncWithPeerOutcome(peerEnvironmentId, changedManifests, true).pipe(Effect.asVoid);

  const gossip: BotPetSync["Service"]["gossip"] = Effect.fn("BotPetSync.gossip")(
    function* (changedManifests, excludeEnvironmentId) {
      if (changedManifests.length === 0 || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      const targets = peers.filter((peer) => peer.environmentId !== excludeEnvironmentId);
      if (targets.length === 0) return;
      yield* Effect.forEach(targets, (peer) => syncWithPeer(peer.environmentId, changedManifests), {
        concurrency: 4,
      });
    },
  );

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
            const outcome = yield* syncWithPeerOutcome(peerEnvironmentId, undefined, true);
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
    gossip,
    start,
  });
});

export const layer = Layer.effect(BotPetSync, make);
