import { deriveMergedBotPetCatalog } from "@t3tools/client-runtime/state/botPets";
import {
  BotPetDigest,
  BotPetName,
  CustomBotPetId,
  EnvironmentId,
  type BotPetCatalogSnapshot,
  type BotPetPackData,
  type BotPetPackManifest,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createBotPetBridgeSync,
  createBotPetPackUrlStore,
  createCustomBotPetSyncCountsAtom,
  resolveCustomBotPetSourceEnvId,
} from "./botPets";

const ENV_A = EnvironmentId.make("env:a");
const ENV_B = EnvironmentId.make("env:b");
const PET_ALPHA = CustomBotPetId.make("alpha");
const PET_BETA = CustomBotPetId.make("beta");
const DIGEST_SHARED = BotPetDigest.make("a".repeat(64));
const DIGEST_BAD = BotPetDigest.make("b".repeat(64));

function makeManifest(overrides: Partial<BotPetPackManifest> = {}): BotPetPackManifest {
  return {
    id: PET_ALPHA,
    name: BotPetName.make("Mochi"),
    format: "svg",
    digest: DIGEST_SHARED,
    states: ["idle", "working", "attention", "stuck", "celebrate"],
    sizeBytes: 120,
    updatedAt: "2026-12-27T01:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeTestAtoms() {
  const registry = AtomRegistry.make();
  const capableEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
  const envSnapshots = new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<BotPetCatalogSnapshot>>
  >();
  const getEnvironmentSnapshotAtom = (environmentId: EnvironmentId) => {
    let existing = envSnapshots.get(environmentId);
    if (existing === undefined) {
      existing = Atom.make<AsyncResult.AsyncResult<BotPetCatalogSnapshot>>(AsyncResult.initial());
      envSnapshots.set(environmentId, existing);
    }
    return existing;
  };
  const mergedCatalogAtom = Atom.make((get) => {
    const envIds = get(capableEnvironmentIdsAtom);
    const entries: Array<{
      readonly environmentId: EnvironmentId;
      readonly snapshot: BotPetCatalogSnapshot;
    }> = [];
    for (const environmentId of envIds) {
      const snap = get(getEnvironmentSnapshotAtom(environmentId));
      if (AsyncResult.isSuccess(snap)) {
        entries.push({ environmentId, snapshot: snap.value });
      }
    }
    return deriveMergedBotPetCatalog(entries);
  });
  const subscribeAtomChanges = <A>(atom: Atom.Atom<A>, listener: () => void) => {
    let initialized = false;
    return registry.subscribe(
      atom,
      () => {
        if (!initialized) {
          initialized = true;
          return;
        }
        listener();
      },
      { immediate: true },
    );
  };
  const setEnvSnapshot = (
    environmentId: EnvironmentId,
    packs: ReadonlyArray<BotPetPackManifest>,
  ) => {
    registry.set(getEnvironmentSnapshotAtom(environmentId), AsyncResult.success({ packs }));
  };
  return {
    registry,
    capableEnvironmentIdsAtom,
    mergedCatalogAtom,
    getEnvironmentSnapshotAtom,
    subscribeAtomChanges,
    setEnvSnapshot,
  };
}

describe("botPets web state", () => {
  it("counts custom pet sync only when both digest and name match the winning manifest", () => {
    const {
      registry,
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
      setEnvSnapshot,
    } = makeTestAtoms();
    const syncCountsAtom = createCustomBotPetSyncCountsAtom({
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
    });

    setEnvSnapshot(ENV_A, [
      makeManifest({
        id: PET_ALPHA,
        name: BotPetName.make("Mochi v2"),
        digest: DIGEST_SHARED,
        updatedAt: "2026-12-27T02:00:00.000Z",
      }),
    ]);
    setEnvSnapshot(ENV_B, [
      makeManifest({
        id: PET_ALPHA,
        name: BotPetName.make("Mochi"),
        digest: DIGEST_SHARED,
        updatedAt: "2026-12-27T01:00:00.000Z",
      }),
    ]);
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);

    expect(registry.get(syncCountsAtom).get(PET_ALPHA)).toEqual({
      syncedCount: 1,
      totalCapableCount: 2,
    });

    setEnvSnapshot(ENV_B, [
      makeManifest({
        id: PET_ALPHA,
        name: BotPetName.make("Mochi v2"),
        digest: DIGEST_SHARED,
        updatedAt: "2026-12-27T02:00:00.000Z",
      }),
    ]);
    expect(registry.get(syncCountsAtom).get(PET_ALPHA)).toEqual({
      syncedCount: 2,
      totalCapableCount: 2,
    });
  });

  it("materializes Blob URLs for remaining icons if the first icon unmounts mid-fetch and targets sourceEnvIdByPetId", async () => {
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    using _createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:test-${++urlCounter}`);
    using _revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    // ENV_A and ENV_B share DIGEST_SHARED under different pet IDs; beta lives only on ENV_B.
    const betaManifest = makeManifest({ id: PET_BETA, digest: DIGEST_SHARED });
    const catalog = deriveMergedBotPetCatalog([
      {
        environmentId: ENV_A,
        snapshot: { packs: [makeManifest({ id: PET_ALPHA, digest: DIGEST_SHARED })] },
      },
      {
        environmentId: ENV_B,
        snapshot: { packs: [betaManifest] },
      },
    ]);
    const sourceEnvId = resolveCustomBotPetSourceEnvId(catalog, PET_BETA);
    expect(sourceEnvId).toBe(ENV_B);

    const fetchDeferred = Promise.withResolvers<{
      readonly _tag: "Success";
      readonly value: BotPetPackData;
    }>();
    const fetchPack = vi.fn().mockReturnValueOnce(fetchDeferred.promise);
    const store = createBotPetPackUrlStore({
      readCachedPack: () => undefined,
      fetchPack,
    });
    using _resetStore: Disposable = { [Symbol.dispose]: () => store.reset() };

    const icon1Listener = vi.fn();
    const icon2Listener = vi.fn();
    const unsubIcon1 = store.subscribe(icon1Listener);
    const unsubIcon2 = store.subscribe(icon2Listener);

    store.ensureLoaded({ petId: PET_BETA, digest: DIGEST_SHARED, sourceEnvId: sourceEnvId! });
    store.ensureLoaded({ petId: PET_BETA, digest: DIGEST_SHARED, sourceEnvId: sourceEnvId! });
    expect(fetchPack).toHaveBeenCalledTimes(1);
    expect(fetchPack).toHaveBeenCalledWith({
      environmentId: ENV_B,
      id: PET_BETA,
      digest: DIGEST_SHARED,
    });

    // Icon 1 unmounts mid-fetch while Icon 2 remains mounted.
    unsubIcon1();

    const validSvgBase64 = btoa("<svg/>");
    fetchDeferred.resolve({
      _tag: "Success",
      value: {
        manifest: betaManifest,
        frames: {
          idle: validSvgBase64,
          working: validSvgBase64,
          attention: validSvgBase64,
          stuck: validSvgBase64,
          celebrate: validSvgBase64,
        },
      },
    });
    await fetchDeferred.promise;
    await Promise.resolve();

    expect(icon1Listener).toHaveBeenCalledTimes(0);
    expect(icon2Listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(DIGEST_SHARED)).toEqual({
      digest: DIGEST_SHARED,
      format: "svg",
      byState: {
        idle: "blob:test-1",
        working: "blob:test-2",
        attention: "blob:test-3",
        stuck: "blob:test-4",
        celebrate: "blob:test-5",
      },
    });

    // Malformed base64 falls back safely without throwing and revokes partial URLs.
    const badManifest = makeManifest({ id: PET_ALPHA, digest: DIGEST_BAD });
    fetchPack.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        manifest: badManifest,
        frames: {
          idle: validSvgBase64,
          working: "!!!not-valid-base64!!!",
        },
      },
    });
    store.ensureLoaded({ petId: PET_ALPHA, digest: DIGEST_BAD, sourceEnvId: ENV_A });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot(DIGEST_BAD)).toBeNull();
    expect(revokedUrls).toEqual(["blob:test-6"]);

    unsubIcon2();
  });

  it("retries bridge sync with backoff after failure and re-syncs after peer disconnect/reconnect", async () => {
    vi.useFakeTimers();
    using _restoreTimers: Disposable = {
      [Symbol.dispose]() {
        vi.useRealTimers();
      },
    };

    const {
      registry,
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
      subscribeAtomChanges,
      setEnvSnapshot,
    } = makeTestAtoms();

    setEnvSnapshot(ENV_A, [makeManifest({ id: PET_ALPHA, digest: DIGEST_SHARED })]);
    setEnvSnapshot(ENV_B, []);
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);

    const writePermissionsAtom = Atom.make<ReadonlyMap<EnvironmentId, boolean>>(
      new Map([
        [ENV_A, true],
        [ENV_B, false],
      ]),
    );

    const runReconcile = vi
      .fn()
      // First pass: ENV_B is read-only (in skippedEnvironmentIds, NOT pendingEnvironmentIds) -> clean latch, zero retry spin!
      .mockResolvedValueOnce({
        _tag: "Success",
        value: { failures: [], skippedEnvironmentIds: [ENV_B], pendingEnvironmentIds: [] },
      })
      // Second pass (after write permission granted): transient failure -> 1s backoff retry.
      .mockResolvedValueOnce({
        _tag: "Success",
        value: {
          failures: [{ stage: "sync-apply", environmentId: ENV_B, error: new Error("blip") }],
          skippedEnvironmentIds: [],
          pendingEnvironmentIds: [],
        },
      })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: { failures: [], skippedEnvironmentIds: [], pendingEnvironmentIds: [] },
      })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: { failures: [], skippedEnvironmentIds: [], pendingEnvironmentIds: [] },
      });

    const stop = createBotPetBridgeSync({
      registry,
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
      writePermissionsAtom,
      subscribeAtomChanges,
      runReconcile,
    });
    using _stopSync: Disposable = { [Symbol.dispose]: stop };

    await vi.advanceTimersByTimeAsync(250);
    expect(runReconcile).toHaveBeenCalledTimes(1);

    // Permanent read-only peer must NOT trigger backoff spin retries.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReconcile).toHaveBeenCalledTimes(1);

    // Granting write permission triggers a fresh reconcile; transient failure retries after 1s.
    registry.set(
      writePermissionsAtom,
      new Map([
        [ENV_A, true],
        [ENV_B, true],
      ]),
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(runReconcile).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runReconcile).toHaveBeenCalledTimes(3);

    // Clean reconciliation latched the signature; no further retries fire while steady.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReconcile).toHaveBeenCalledTimes(3);

    // Peer disconnects (readyCount < 2) and reconnects with the same signature -> must re-sync.
    registry.set(capableEnvironmentIdsAtom, [ENV_A]);
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);
    await vi.advanceTimersByTimeAsync(250);
    expect(runReconcile).toHaveBeenCalledTimes(4);
  });

  it("ignores unchanged-signature notifications during retry backoff and after exhausting max retries", async () => {
    vi.useFakeTimers();
    using _restoreTimers: Disposable = {
      [Symbol.dispose]() {
        vi.useRealTimers();
      },
    };

    const {
      registry,
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
      subscribeAtomChanges,
      setEnvSnapshot,
    } = makeTestAtoms();

    setEnvSnapshot(ENV_A, [makeManifest({ id: PET_ALPHA, digest: DIGEST_SHARED })]);
    setEnvSnapshot(ENV_B, []);
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);

    const writePermissionsAtom = Atom.make<ReadonlyMap<EnvironmentId, boolean>>(
      new Map([
        [ENV_A, true],
        [ENV_B, true],
      ]),
    );

    const runReconcile = vi.fn().mockResolvedValue({
      _tag: "Success",
      value: {
        failures: [{ stage: "sync-apply", environmentId: ENV_B, error: new Error("rejected") }],
        pendingEnvironmentIds: [],
      },
    });

    const stop = createBotPetBridgeSync({
      registry,
      capableEnvironmentIdsAtom,
      mergedCatalogAtom,
      getEnvironmentSnapshotAtom,
      writePermissionsAtom,
      subscribeAtomChanges,
      runReconcile,
    });
    using _stopSync: Disposable = { [Symbol.dispose]: stop };

    // Initial attempt after 250ms debounce fails -> schedules 1s backoff.
    await vi.advanceTimersByTimeAsync(250);
    expect(runReconcile).toHaveBeenCalledTimes(1);

    // Emit an unchanged-signature notification at +100ms; must NOT reset the 1s backoff to 250ms.
    await vi.advanceTimersByTimeAsync(100);
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);
    await vi.advanceTimersByTimeAsync(400);
    expect(runReconcile).toHaveBeenCalledTimes(1);

    // Exhaust all 5 bounded backoff retries (1s + 2s + 4s + 8s + 16s = 31s total).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runReconcile).toHaveBeenCalledTimes(6);

    // Unchanged-signature notifications after retry exhaustion must NOT bypass the retry cap.
    registry.set(capableEnvironmentIdsAtom, [ENV_A, ENV_B]);
    registry.set(
      writePermissionsAtom,
      new Map([
        [ENV_A, true],
        [ENV_B, true],
      ]),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReconcile).toHaveBeenCalledTimes(6);
  });
});
