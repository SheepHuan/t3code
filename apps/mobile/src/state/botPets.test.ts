// oxlint-disable t3code/no-mock-soup-in-tests -- stubs React Native/Expo connection runtime atoms in jsdom to exercise mobile bot pet cache and bridge sync lifecycles.
import { RegistryContext } from "@effect/atom-react";
import {
  deriveMergedBotPetCatalog,
  type MergedBotPetCatalog,
  type ReconcileConnectedBotPetsResult,
} from "@t3tools/client-runtime/state/botPets";
import {
  BOT_PET_PACK_STATES,
  CustomBotPetId,
  EnvironmentId,
  type BotPetCatalogSnapshot,
  type BotPetDigest,
  type BotPetPackData,
  type BotPetPackManifest,
  type IsoDateTime,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

const state = vi.hoisted(() => ({
  connectedEnvIdsAtom: null as Atom.Writable<ReadonlyArray<EnvironmentId>> | null,
  configByEnv: new Map<
    EnvironmentId,
    Atom.Writable<
      { readonly environment: { readonly capabilities: { readonly botPets: boolean } } } | undefined
    >
  >(),
  catalogByEnv: new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<BotPetCatalogSnapshot, never>>
  >(),
  mergedCatalogAtom: null as Atom.Writable<MergedBotPetCatalog> | null,
  cachedPacks: new Map<BotPetDigest, BotPetPackData>(),
  fetchPackSpy: vi.fn(),
  reconcileSpy: vi.fn(),
}));

vi.mock("../connection/runtime", () => ({
  connectionAtomRuntime: {},
}));

vi.mock("./presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const atom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);
  state.connectedEnvIdsAtom = atom;
  return {
    connectedEnvironmentIdsAtom: atom,
  };
});

vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      configValueAtom: (environmentId: EnvironmentId) => {
        let atom = state.configByEnv.get(environmentId);
        if (atom === undefined) {
          atom = Atom.make<
            | {
                readonly environment: { readonly capabilities: { readonly botPets: boolean } };
              }
            | undefined
          >(undefined).pipe(Atom.keepAlive);
          state.configByEnv.set(environmentId, atom);
        }
        return atom;
      },
    },
  };
});

vi.mock("@t3tools/client-runtime/state/botPets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/botPets")>();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const catalogAtomFor = (environmentId: EnvironmentId) => {
    let atom = state.catalogByEnv.get(environmentId);
    if (atom === undefined) {
      atom = Atom.make<AsyncResult.AsyncResult<BotPetCatalogSnapshot, never>>(
        AsyncResult.initial(),
      ).pipe(Atom.keepAlive);
      state.catalogByEnv.set(environmentId, atom);
    }
    return atom;
  };
  const mergedAtom = Atom.make<MergedBotPetCatalog>({
    activePacks: [],
    allPacks: [],
    activeById: new Map(),
    sourceEnvIdByPetId: new Map(),
    sourceEnvIdByDigest: new Map(),
  }).pipe(Atom.keepAlive);
  state.mergedCatalogAtom = mergedAtom;
  return {
    ...actual,
    createBotPetAtoms: () => ({
      environmentBotPetsAtom: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
        catalogAtomFor(environmentId),
      mergedCatalogAtom: mergedAtom,
      syncWritePermissionsAtom: Atom.make<ReadonlyMap<EnvironmentId, boolean>>(new Map()).pipe(
        Atom.keepAlive,
      ),
      readCachedPack: (digest: BotPetDigest) => state.cachedPacks.get(digest),
      fetchPack: { kind: "fetchPack" },
      upsert: { kind: "upsert" },
      remove: { kind: "remove" },
      reconcileConnected: { kind: "reconcileConnected" },
    }),
  };
});

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (_registry: unknown, command: { readonly kind?: string }, input: unknown) => {
    if (command.kind === "fetchPack") return state.fetchPackSpy(input);
    if (command.kind === "reconcileConnected") return state.reconcileSpy(input);
    return Promise.resolve({ _tag: "Failure", cause: new Error("Unexpected command") });
  },
}));

vi.mock("./use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

import { appAtomRegistry } from "./atom-registry";
import {
  deriveCustomBotPetSyncCounts,
  installBotPetBridgeSync,
  useCustomBotPetPack,
  useEnvironmentBotPetIds,
} from "./botPets";
import { rasterizeStaticSvgToPngDataUri } from "./botPetSvgRasterizer";

function makeManifest(
  overrides: Partial<BotPetPackManifest> & {
    readonly id: CustomBotPetId;
    readonly digest: BotPetDigest;
  },
): BotPetPackManifest {
  return {
    name: "Mochi",
    format: "webp",
    states: BOT_PET_PACK_STATES,
    sizeBytes: 512,
    updatedAt: "2026-04-01T00:00:00.000Z" as IsoDateTime,
    deletedAt: null,
    updatedByEnvironmentId: ENV_A,
    ...overrides,
  };
}

function setEnvCapabilities(environmentId: EnvironmentId, botPets: boolean) {
  let atom = state.configByEnv.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<
      | {
          readonly environment: { readonly capabilities: { readonly botPets: boolean } };
        }
      | undefined
    >(undefined).pipe(Atom.keepAlive);
    state.configByEnv.set(environmentId, atom);
  }
  appAtomRegistry.set(atom, { environment: { capabilities: { botPets } } });
}

function setEnvCatalog(environmentId: EnvironmentId, packs: ReadonlyArray<BotPetPackManifest>) {
  let atom = state.catalogByEnv.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<AsyncResult.AsyncResult<BotPetCatalogSnapshot, never>>(
      AsyncResult.initial(),
    ).pipe(Atom.keepAlive);
    state.catalogByEnv.set(environmentId, atom);
  }
  appAtomRegistry.set(atom, AsyncResult.success({ packs }));
  const snapshots: Array<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: BotPetCatalogSnapshot;
  }> = [];
  for (const [envId, envAtom] of state.catalogByEnv) {
    const value = appAtomRegistry.get(envAtom);
    if (AsyncResult.isSuccess(value)) {
      snapshots.push({ environmentId: envId, snapshot: value.value });
    }
  }
  appAtomRegistry.set(state.mergedCatalogAtom!, deriveMergedBotPetCatalog(snapshots));
}

describe("deriveCustomBotPetSyncCounts", () => {
  it("requires both digest and name to match the winner so renames show pending sync", () => {
    const petId = CustomBotPetId.make("mochi");
    const digest = "1".repeat(64) as BotPetDigest;
    const renamed = makeManifest({
      id: petId,
      name: "Mochi Prime",
      digest,
      updatedAt: "2026-04-02T00:00:00.000Z" as IsoDateTime,
    });
    const staleName = makeManifest({
      id: petId,
      name: "Mochi",
      digest,
      updatedAt: "2026-04-01T00:00:00.000Z" as IsoDateTime,
    });
    const merged = deriveMergedBotPetCatalog([
      { environmentId: ENV_A, snapshot: { packs: [renamed] } },
      { environmentId: ENV_B, snapshot: { packs: [staleName] } },
    ]);

    const countsBeforeSync = deriveCustomBotPetSyncCounts({
      mergedCatalog: merged,
      capableEnvironmentIds: [ENV_A, ENV_B],
      snapshotsByEnv: new Map([
        [ENV_A, { packs: [renamed] }],
        [ENV_B, { packs: [staleName] }],
      ]),
    });
    expect(countsBeforeSync.get(petId)).toEqual({ syncedCount: 1, totalCapableCount: 2 });

    const countsAfterSync = deriveCustomBotPetSyncCounts({
      mergedCatalog: merged,
      capableEnvironmentIds: [ENV_A, ENV_B],
      snapshotsByEnv: new Map([
        [ENV_A, { packs: [renamed] }],
        [ENV_B, { packs: [renamed] }],
      ]),
    });
    expect(countsAfterSync.get(petId)).toEqual({ syncedCount: 2, totalCapableCount: 2 });
  });
});

describe("useCustomBotPetPack", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    root = createRoot(container);
    state.cachedPacks.clear();
    state.fetchPackSpy.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it("materializes the cache for still-mounted icons even if the initiating icon unmounts mid-fetch and prefers sourceEnvIdByPetId", async () => {
    const petId = CustomBotPetId.make("unmount-race");
    const digest = "2".repeat(64) as BotPetDigest;
    const manifest = makeManifest({ id: petId, digest });
    appAtomRegistry.set(state.mergedCatalogAtom!, {
      activePacks: [manifest],
      allPacks: [manifest],
      activeById: new Map([[petId, manifest]]),
      sourceEnvIdByPetId: new Map([[petId, ENV_B]]),
      sourceEnvIdByDigest: new Map([[digest, ENV_A]]),
    });

    let resolveFetch: ((value: unknown) => void) | null = null;
    state.fetchPackSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    function Consumer({ id }: { readonly id: string }) {
      const pack = useCustomBotPetPack(petId);
      return createElement("span", { "data-consumer": id }, pack?.byState.idle ?? "loading");
    }

    function Harness({ showFirst }: { readonly showFirst: boolean }) {
      return createElement(
        RegistryContext.Provider,
        { value: appAtomRegistry },
        showFirst ? createElement(Consumer, { id: "first" }) : null,
        createElement(Consumer, { id: "second" }),
      );
    }

    act(() => root.render(createElement(Harness, { showFirst: true })));
    expect(state.fetchPackSpy).toHaveBeenCalledTimes(1);
    expect(state.fetchPackSpy).toHaveBeenCalledWith({
      environmentId: ENV_B,
      id: petId,
      digest,
    });

    // Unmount the first consumer that initiated the fetch while the request is still in flight.
    act(() => root.render(createElement(Harness, { showFirst: false })));
    expect(container.querySelector('[data-consumer="second"]')?.textContent).toBe("loading");

    await act(async () => {
      resolveFetch?.({
        _tag: "Success",
        value: {
          manifest,
          frames: { idle: "UklGRg==" },
        } satisfies BotPetPackData,
      });
    });

    expect(container.querySelector('[data-consumer="second"]')?.textContent).toBe(
      "data:image/webp;base64,UklGRg==",
    );
  });

  it("rasterizes custom SVG pets into crisp 72x72 PNG data URIs for iOS native navigation and gates legacy environments", async () => {
    const sampleSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" fill="#f59e0b"/><circle cx="12" cy="12" r="4" fill="#111827"/></svg>';
    const pngUri = rasterizeStaticSvgToPngDataUri(sampleSvg, 72);
    expect(pngUri).not.toBeNull();
    expect(pngUri?.startsWith("data:image/png;base64,")).toBe(true);
    const pngBytes = Buffer.from(pngUri!.slice("data:image/png;base64,".length), "base64");
    // Verify PNG signature & 72x72 IHDR dimensions.
    expect([...pngBytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(pngBytes.readUInt32BE(16)).toBe(72);
    expect(pngBytes.readUInt32BE(20)).toBe(72);

    // useCustomBotPetPack exposes nativeNavIconUri for SVG custom packs.
    const svgPetId = CustomBotPetId.make("pixel-fox");
    const svgDigest = "7".repeat(64) as BotPetDigest;
    const svgManifest = makeManifest({ id: svgPetId, format: "svg", digest: svgDigest });
    appAtomRegistry.set(state.mergedCatalogAtom!, {
      activePacks: [svgManifest],
      allPacks: [svgManifest],
      activeById: new Map([[svgPetId, svgManifest]]),
      sourceEnvIdByPetId: new Map([[svgPetId, ENV_A]]),
      sourceEnvIdByDigest: new Map([[svgDigest, ENV_A]]),
    });
    state.fetchPackSpy.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        manifest: svgManifest,
        frames: { idle: Buffer.from(sampleSvg, "utf8").toString("base64") },
      } satisfies BotPetPackData,
    });

    function SvgConsumer() {
      const pack = useCustomBotPetPack(svgPetId);
      const legacyEnv = EnvironmentId.make("env-legacy-no-pets");
      const legacyIds = useEnvironmentBotPetIds(legacyEnv);
      return createElement(
        "div",
        null,
        createElement("span", { "data-nav-uri": "" }, pack?.nativeNavIconUri ?? "none"),
        createElement("span", { "data-legacy-count": "" }, String(legacyIds.size)),
      );
    }

    await act(async () => {
      root.render(
        createElement(
          RegistryContext.Provider,
          { value: appAtomRegistry },
          createElement(SvgConsumer),
        ),
      );
    });
    expect(
      container.querySelector("[data-nav-uri]")?.textContent?.startsWith("data:image/png;base64,"),
    ).toBe(true);
    expect(container.querySelector("[data-legacy-count]")?.textContent).toBe("0");
    // Legacy server without capabilities.botPets must never have had a subscription atom instantiated.
    expect(state.catalogByEnv.has(EnvironmentId.make("env-legacy-no-pets"))).toBe(false);
  });
});

describe("installBotPetBridgeSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.reconcileSpy.mockReset();
    appAtomRegistry.set(state.connectedEnvIdsAtom!, []);
    state.catalogByEnv.clear();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  const makeReconcileResult = (
    overrides: Partial<ReconcileConnectedBotPetsResult> = {},
  ): { readonly _tag: "Success"; readonly value: ReconcileConnectedBotPetsResult } => ({
    _tag: "Success",
    value: {
      merged: {
        activePacks: [],
        allPacks: [],
        activeById: new Map(),
        sourceEnvIdByPetId: new Map(),
        sourceEnvIdByDigest: new Map(),
      },
      eligibleEnvironmentIds: [ENV_A, ENV_B],
      skippedEnvironmentIds: [],
      pendingEnvironmentIds: [],
      appliedEnvironmentIds: [],
      transferredPackCount: 0,
      failures: [],
      ...overrides,
    },
  });

  it("retries with backoff after failure or pending environment, does not spin on permanent read-only peers, and clears latch when readyCount drops below 2", async () => {
    const petId = CustomBotPetId.make("bridge-pet");
    const manifest = makeManifest({ id: petId, digest: "3".repeat(64) as BotPetDigest });

    setEnvCapabilities(ENV_A, true);
    setEnvCapabilities(ENV_B, true);
    appAtomRegistry.set(state.connectedEnvIdsAtom!, [ENV_A, ENV_B]);
    setEnvCatalog(ENV_A, [manifest]);
    setEnvCatalog(ENV_B, []);

    state.reconcileSpy
      .mockResolvedValueOnce({ _tag: "Failure", cause: new Error("transient") })
      .mockResolvedValueOnce(
        makeReconcileResult({
          skippedEnvironmentIds: [ENV_B],
          pendingEnvironmentIds: [ENV_B],
        }),
      )
      // Permanent read-only env (skippedEnvironmentIds populated, pendingEnvironmentIds empty) -> clean latch, no spin.
      .mockResolvedValueOnce(
        makeReconcileResult({
          skippedEnvironmentIds: [ENV_B],
          pendingEnvironmentIds: [],
        }),
      )
      .mockResolvedValueOnce(makeReconcileResult());

    const dispose = installBotPetBridgeSync();
    try {
      // Initial debounce -> attempt 1 fails -> clears latch & schedules 1s backoff.
      await vi.advanceTimersByTimeAsync(250);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(1);

      // 1s backoff -> attempt 2 returns pendingEnvironmentIds -> schedules 2s backoff.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(2);

      // 2s backoff -> attempt 3 succeeds with read-only skip only -> latches signature and stops retrying.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(3);

      // Drop below 2 connected machines -> clears latch.
      appAtomRegistry.set(state.connectedEnvIdsAtom!, [ENV_A]);
      await vi.advanceTimersByTimeAsync(250);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(3);

      // Reconnect with the same catalog signature -> reconciles again instead of staying latched.
      appAtomRegistry.set(state.connectedEnvIdsAtom!, [ENV_A, ENV_B]);
      await vi.advanceTimersByTimeAsync(250);
      expect(state.reconcileSpy).toHaveBeenCalledTimes(4);
    } finally {
      dispose();
    }
  });
});
