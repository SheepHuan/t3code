import {
  BOT_MEMORY_SYNC_MAX_RECORDS,
  BotMemoryError,
  EnvironmentHttpApi,
  compareBotMemoryHlc,
  type BotMemoryId,
  type BotMemorySyncPayload,
  type BotMemorySyncRecord,
  type BotMemorySyncResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_SYNC_SOURCE_HEADER } from "../peer/http.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotMemoryService from "./BotMemoryService.ts";

const PeerBotMemorySyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const PEER_BOT_MEMORY_SYNC_TIMEOUT = Duration.seconds(15);
const PEER_BOT_MEMORY_SYNC_SAFETY_PAGE_LIMIT = 1_000;
const PEER_BOT_MEMORY_SYNC_RETRY_DELAYS = [
  Duration.seconds(3),
  Duration.seconds(10),
  Duration.seconds(30),
] as const;
const PEER_BOT_MEMORY_SYNC_REJECTED_COOLDOWN = Duration.minutes(15);
const MAX_REJECTED_PEER_COOLDOWN_ENTRIES = 256;

const extractHttpStatus = (err: object): number | null => {
  const record = err as {
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown } | undefined;
    readonly reason?: { readonly response?: { readonly status?: unknown } | undefined } | undefined;
  };
  if (typeof record.status === "number") return record.status;
  if (typeof record.response?.status === "number") return record.response.status;
  if (typeof record.reason?.response?.status === "number") return record.reason.response.status;
  return null;
};

const isAuthorizationRejection = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const tag = (err as { readonly _tag?: unknown })._tag;
  if (tag === "EnvironmentHttpForbiddenError" || tag === "EnvironmentHttpUnauthorizedError") {
    return true;
  }
  const status = extractHttpStatus(err);
  return status === 401 || status === 403;
};

const isUnsupportedPeerRoute = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const tag = (err as { readonly _tag?: unknown })._tag;
  if (tag === "EnvironmentHttpNotFoundError") return true;
  const status = extractHttpStatus(err);
  return status === 404 || status === 405 || status === 501;
};

function computePeerMissingRecords(
  peerById: ReadonlyMap<BotMemoryId, BotMemorySyncRecord>,
  localRecords: ReadonlyArray<BotMemorySyncRecord>,
): ReadonlyArray<BotMemorySyncRecord> {
  return localRecords.filter((localRec) => {
    const peerRec = peerById.get(localRec.id);
    if (peerRec === undefined) return true;
    return compareBotMemoryHlc(localRec, peerRec) > 0;
  });
}

export class BotMemorySyncService extends Context.Service<
  BotMemorySyncService,
  {
    readonly syncWithPeer: (
      peerEnvironmentId: EnvironmentId,
      payload?: BotMemorySyncPayload,
    ) => Effect.Effect<void>;
    readonly gossip: (excludeEnvironmentId?: EnvironmentId) => Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/BotMemorySyncService") {}

const make = Effect.gen(function* () {
  const memoryService = yield* BotMemoryService.BotMemoryService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const httpClient = yield* PeerLinks.peerHttpClient;
  const syncPullMutex = yield* Semaphore.make(1);

  const isSyncEnabled = Effect.fnUntraced(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    return settings !== null && settings.botEnabled && settings.botMemorySyncEnabled;
  });

  const collectAllLocalPortable = Effect.fnUntraced(function* () {
    const all: Array<BotMemorySyncRecord> = [];
    let afterId: BotMemoryId | null = null;
    for (let page = 0; page < PEER_BOT_MEMORY_SYNC_SAFETY_PAGE_LIMIT; page += 1) {
      const currentAfterId: BotMemoryId | null = afterId;
      const res: {
        readonly records: ReadonlyArray<BotMemorySyncRecord>;
        readonly nextAfterId: BotMemoryId | null;
      } = yield* memoryService.exportSyncSnapshot(currentAfterId);
      all.push(...res.records);
      if (res.nextAfterId === null) {
        return all;
      }
      if (currentAfterId !== null && res.nextAfterId <= currentAfterId) {
        return yield* new BotMemoryError({
          reason: "io_failed",
          cause: "Local bot memory sync cursor did not advance",
        });
      }
      afterId = res.nextAfterId;
    }
    return yield* new BotMemoryError({
      reason: "io_failed",
      cause: "Local bot memory sync exceeded safety pagination page limit",
    });
  });

  const syncWithPeerOutcome = Effect.fn("BotMemorySyncService.syncWithPeerOutcome")(function* (
    peerEnvironmentId: EnvironmentId,
    payload: BotMemorySyncPayload | undefined,
    allowFollowUp: boolean,
  ): Effect.fn.Return<"synced" | "skipped" | "rejected" | "failed"> {
    if (peerLinks.disabled !== undefined) return "skipped";
    if (!(yield* isSyncEnabled())) return "skipped";

    return yield* Effect.gen(function* () {
      const [resolved, self] = yield* Effect.all([
        peerLinks.resolve(peerEnvironmentId),
        environment.getDescriptor,
      ]);
      // Fenced / read-only links cannot mutate a peer's Bot memories; skip outbound write sync.
      if (resolved.link !== undefined && resolved.link.access !== "full-access") {
        return "skipped" as const;
      }
      const authHeaders = {
        ...PeerLinks.peerAuthHeaders(resolved),
        [PEER_SYNC_SOURCE_HEADER]: self.environmentId,
      };
      const client = yield* HttpApiClient.make(PeerBotMemorySyncApi, {
        baseUrl: resolved.url,
        transformClient: HttpClient.mapRequest((request) =>
          HttpClientRequest.setHeaders(request, authHeaders),
        ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

      // Content-free authenticated pull establishes remote opt-in before transmitting any local records.
      // Serialize complete peer pull+reconcile sessions so concurrent peers cannot interleave
      // global pin reconciliation with unseen later pages.
      const peerById = new Map<BotMemoryId, BotMemorySyncRecord>();
      const pullResult = yield* syncPullMutex.withPermit(
        memoryService.withSyncPull(
          Effect.gen(function* () {
            let peerAfterId: BotMemoryId | null = null;
            let pullCompleted = false;
            for (let page = 0; page < PEER_BOT_MEMORY_SYNC_SAFETY_PAGE_LIMIT; page += 1) {
              if (!(yield* isSyncEnabled())) return "skipped" as const;
              const currentAfterId: BotMemoryId | null = peerAfterId;
              const response: BotMemorySyncResult = yield* client.peerLink
                .botMemorySync({
                  headers: {},
                  payload: {
                    records: [],
                    ...(currentAfterId !== null ? { afterId: currentAfterId } : {}),
                  },
                })
                .pipe(Effect.timeout(PEER_BOT_MEMORY_SYNC_TIMEOUT));
              if (page === 0) {
                yield* peerLinks
                  .recordOutcome(peerEnvironmentId, { error: null })
                  .pipe(Effect.ignore);
              }
              for (const rec of response.snapshot.records) {
                peerById.set(rec.id, rec);
              }
              if (response.snapshot.records.length > 0) {
                yield* memoryService.applyRemoteSync(response.snapshot, peerEnvironmentId, {
                  reconcilePins: false,
                  isPullSnapshot: true,
                });
              }
              const nextCursor = response.nextAfterId ?? null;
              if (nextCursor === null) {
                pullCompleted = true;
                break;
              }
              if (currentAfterId !== null && nextCursor <= currentAfterId) {
                return yield* new BotMemoryError({
                  reason: "io_failed",
                  cause: "Remote bot memory sync cursor did not advance",
                });
              }
              peerAfterId = nextCursor;
            }
            if (!pullCompleted) {
              return yield* new BotMemoryError({
                reason: "io_failed",
                cause: "Remote bot memory sync exceeded safety pagination page limit",
              });
            }
            return "pulled" as const;
          }),
        ),
      );
      if (pullResult === "skipped") return "skipped" as const;

      if (allowFollowUp) {
        if (!(yield* isSyncEnabled())) return "skipped" as const;
        const localRecords = payload?.records ?? (yield* collectAllLocalPortable());
        const peerMissing = computePeerMissingRecords(peerById, localRecords);
        for (let offset = 0; offset < peerMissing.length; offset += BOT_MEMORY_SYNC_MAX_RECORDS) {
          if (!(yield* isSyncEnabled())) return "skipped" as const;
          const batch = peerMissing.slice(offset, offset + BOT_MEMORY_SYNC_MAX_RECORDS);
          const moreBatches = offset + BOT_MEMORY_SYNC_MAX_RECORDS < peerMissing.length;
          yield* client.peerLink
            .botMemorySync({
              headers: {},
              payload: { records: batch, ...(moreBatches ? { moreBatches: true } : {}) },
            })
            .pipe(Effect.timeout(PEER_BOT_MEMORY_SYNC_TIMEOUT));
        }
      }
      return "synced" as const;
    }).pipe(
      Effect.catchCause((cause) => {
        if (isAuthorizationRejection(cause)) {
          return Effect.logDebug("Peer bot memory sync refused by authorization/opt-in policy", {
            peerEnvironmentId,
            cause,
          }).pipe(Effect.as("rejected" as const));
        }
        if (isUnsupportedPeerRoute(cause)) {
          return Effect.logDebug("Peer does not support bot memory sync route yet; skipping", {
            peerEnvironmentId,
          }).pipe(Effect.as("skipped" as const));
        }
        return peerLinks
          .recordOutcome(peerEnvironmentId, { error: Cause.pretty(cause).slice(0, 240) })
          .pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.logDebug("Peer bot memory sync failed", { peerEnvironmentId, cause }),
            ),
            Effect.as("failed" as const),
          );
      }),
    );
  });

  const syncWithPeer: BotMemorySyncService["Service"]["syncWithPeer"] = (
    peerEnvironmentId,
    payload,
  ) => syncWithPeerOutcome(peerEnvironmentId, payload, true).pipe(Effect.asVoid);

  const gossip: BotMemorySyncService["Service"]["gossip"] = Effect.fn(
    "BotMemorySyncService.gossip",
  )(function* (excludeEnvironmentId) {
    if (peerLinks.disabled !== undefined) return;
    if (!(yield* isSyncEnabled())) return;
    const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
    const targets = peers.filter((peer) => peer.environmentId !== excludeEnvironmentId);
    if (targets.length === 0) return;
    yield* Effect.forEach(targets, (peer) => syncWithPeer(peer.environmentId), {
      concurrency: 4,
      discard: true,
    });
  });

  const start: BotMemorySyncService["Service"]["start"] = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const inFlightPeers = new Set<EnvironmentId>();
    const dirtyPeers = new Set<EnvironmentId>();
    const resetPendingPeers = new Set<EnvironmentId>();
    const retryAttemptByPeer = new Map<EnvironmentId, number>();
    const rejectedUntilByPeer = new Map<EnvironmentId, number>();

    const recordPeerRejection = (peerEnvironmentId: EnvironmentId, nowMs: number) => {
      rejectedUntilByPeer.delete(peerEnvironmentId);
      if (rejectedUntilByPeer.size >= MAX_REJECTED_PEER_COOLDOWN_ENTRIES) {
        const oldest = rejectedUntilByPeer.keys().next().value;
        if (oldest !== undefined) rejectedUntilByPeer.delete(oldest);
      }
      rejectedUntilByPeer.set(
        peerEnvironmentId,
        nowMs + Duration.toMillis(PEER_BOT_MEMORY_SYNC_REJECTED_COOLDOWN),
      );
    };

    const schedulePeerSync = Effect.fn("BotMemorySyncService.schedulePeerSync")(function* (
      peerEnvironmentId: EnvironmentId,
      resetRetries: boolean,
    ) {
      if (peerLinks.disabled !== undefined) return;
      if (!(yield* isSyncEnabled())) return;
      if (resetRetries) {
        retryAttemptByPeer.delete(peerEnvironmentId);
        rejectedUntilByPeer.delete(peerEnvironmentId);
      } else {
        const rejectedUntil = rejectedUntilByPeer.get(peerEnvironmentId);
        if (rejectedUntil !== undefined) {
          if ((yield* Clock.currentTimeMillis) < rejectedUntil) return;
          rejectedUntilByPeer.delete(peerEnvironmentId);
        }
      }
      if (inFlightPeers.has(peerEnvironmentId)) {
        dirtyPeers.add(peerEnvironmentId);
        if (resetRetries) {
          resetPendingPeers.add(peerEnvironmentId);
        }
        return;
      }
      inFlightPeers.add(peerEnvironmentId);
      yield* Effect.gen(function* () {
        try {
          while (true) {
            dirtyPeers.delete(peerEnvironmentId);
            resetPendingPeers.delete(peerEnvironmentId);
            const outcome = yield* syncWithPeerOutcome(peerEnvironmentId, undefined, true);
            if (outcome === "rejected") {
              retryAttemptByPeer.delete(peerEnvironmentId);
              if (resetPendingPeers.delete(peerEnvironmentId)) {
                continue;
              }
              recordPeerRejection(peerEnvironmentId, yield* Clock.currentTimeMillis);
              // Drop dirty triggers queued while this attempt ran so a rejecting peer is not
              // immediately probed again with a duplicate 403/401 request.
              dirtyPeers.delete(peerEnvironmentId);
              break;
            }
            if (outcome === "synced" || outcome === "skipped") {
              if (outcome === "synced") {
                rejectedUntilByPeer.delete(peerEnvironmentId);
              }
              retryAttemptByPeer.delete(peerEnvironmentId);
              if (!dirtyPeers.has(peerEnvironmentId)) break;
              continue;
            }
            const attempt = retryAttemptByPeer.get(peerEnvironmentId) ?? 0;
            const delay = PEER_BOT_MEMORY_SYNC_RETRY_DELAYS[attempt];
            if (delay === undefined) {
              retryAttemptByPeer.delete(peerEnvironmentId);
              break;
            }
            retryAttemptByPeer.set(peerEnvironmentId, attempt + 1);
            yield* Effect.sleep(delay);
          }
        } finally {
          inFlightPeers.delete(peerEnvironmentId);
          resetPendingPeers.delete(peerEnvironmentId);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer bot memory sync worker stopped", { peerEnvironmentId, cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

    const scheduleAllPeers = Effect.fnUntraced(function* (
      excludeEnvironmentId?: EnvironmentId,
      resetRetries = false,
    ) {
      if (peerLinks.disabled !== undefined) return;
      if (!(yield* isSyncEnabled())) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      for (const peer of peers) {
        if (peer.environmentId === excludeEnvironmentId) continue;
        yield* schedulePeerSync(peer.environmentId, resetRetries);
      }
    });

    yield* memoryService.syncChanges.pipe(
      Stream.runForEach((event) => {
        if (event.sourcePeerEnvironmentId !== undefined) {
          rejectedUntilByPeer.delete(event.sourcePeerEnvironmentId);
        }
        return scheduleAllPeers(event.sourcePeerEnvironmentId, false);
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Bot memory sync gossip stream stopped", { cause }),
      ),
      Effect.forkScoped,
    );

    // Promote implicit local-only portable items only on an observed botMemorySyncEnabled false -> true
    // transition (never on botEnabled toggling or after a failed initial settings read).
    let previousMemorySyncEnabled: boolean | null = yield* serverSettings.getSettings.pipe(
      Effect.map((current) => current.botMemorySyncEnabled),
      Effect.orElseSucceed(() => null),
    );
    yield* serverSettings.streamChanges.pipe(
      Stream.runForEach((current) => {
        const flippedSyncOn =
          previousMemorySyncEnabled === false && current.botMemorySyncEnabled === true;
        previousMemorySyncEnabled = current.botMemorySyncEnabled;
        if (!current.botEnabled || !current.botMemorySyncEnabled) {
          return Effect.void;
        }
        if (flippedSyncOn) {
          return memoryService
            .promotePortableMemoriesForSync()
            .pipe(Effect.ignore, Effect.andThen(scheduleAllPeers(undefined, true)));
        }
        return Effect.void;
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Bot memory sync settings watcher stopped", { cause }),
      ),
      Effect.forkScoped,
    );

    if (peerLinks.linkEvents !== undefined) {
      yield* peerLinks.linkEvents.pipe(
        Stream.runForEach((peerEnvironmentId) => schedulePeerSync(peerEnvironmentId, true)),
        Effect.catchCause((cause) =>
          Effect.logDebug("Bot memory sync link stream stopped", { cause }),
        ),
        Effect.forkScoped,
      );
    }

    yield* scheduleAllPeers(undefined, true).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Initial peer bot memory sync failed", { cause }),
      ),
      Effect.forkScoped,
    );
  });

  return BotMemorySyncService.of({
    syncWithPeer,
    gossip,
    start,
  });
});

export const layer = Layer.effect(BotMemorySyncService, make);
