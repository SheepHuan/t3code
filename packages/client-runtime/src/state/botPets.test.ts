import { describe, expect, it } from "@effect/vitest";
import {
  BOT_PET_PACK_STATES,
  BotPetDigest,
  BotPetError,
  type BotPetPackData,
  type BotPetPackManifest,
  CustomBotPetId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  deriveMergedBotPetCatalog,
  disambiguateCustomBotPetId,
  reconcileConnectedBotPets,
  type ReconcileConnectedBotPetsTransport,
} from "./botPets.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envLegacy = EnvironmentId.make("env-legacy");

const sampleSvgBase64 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
  "utf8",
).toString("base64");

function makeManifest(input: {
  readonly id: string;
  readonly name?: string;
  readonly format?: BotPetPackManifest["format"];
  readonly digest: string;
  readonly updatedAt: string;
  readonly deletedAt?: string | null;
  readonly updatedByEnvironmentId?: EnvironmentId;
  readonly spriteLayout?: BotPetPackManifest["spriteLayout"];
}): BotPetPackManifest {
  return {
    id: CustomBotPetId.make(input.id),
    name: input.name ?? input.id,
    format: input.format ?? "svg",
    digest: BotPetDigest.make(input.digest),
    states: BOT_PET_PACK_STATES,
    sizeBytes: NonNegativeInt.make(256),
    updatedAt: IsoDateTime.make(input.updatedAt),
    deletedAt: input.deletedAt ? IsoDateTime.make(input.deletedAt) : null,
    ...(input.updatedByEnvironmentId
      ? { updatedByEnvironmentId: input.updatedByEnvironmentId }
      : {}),
    ...(input.spriteLayout ? { spriteLayout: input.spriteLayout } : {}),
  };
}

describe("client-runtime botPets sync", () => {
  it("merges multi-environment snapshots and hides tombstoned pets from activePacks", () => {
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);
    const catalog = deriveMergedBotPetCatalog([
      {
        environmentId: envA,
        snapshot: {
          packs: [
            makeManifest({
              id: "mochi",
              name: "Mochi",
              digest: digestA,
              updatedAt: "2026-04-01T00:00:00.000Z",
            }),
            makeManifest({
              id: "old",
              name: "Old",
              digest: digestB,
              updatedAt: "2026-04-01T00:00:00.000Z",
            }),
          ],
        },
      },
      {
        environmentId: envB,
        snapshot: {
          packs: [
            makeManifest({
              id: "old",
              name: "Old",
              digest: digestB,
              updatedAt: "2026-04-01T01:00:00.000Z",
              deletedAt: "2026-04-01T01:00:00.000Z",
            }),
          ],
        },
      },
    ]);

    expect(catalog.activePacks.map((pack) => pack.id)).toEqual([CustomBotPetId.make("mochi")]);
    expect(catalog.allPacks).toHaveLength(2);
    expect(catalog.sourceEnvIdByDigest.get(BotPetDigest.make(digestA))).toBe(envA);
  });

  it.effect(
    "automatically syncs missing packs, skips already-owned digests, propagates tombstones, and skips legacy servers",
    () =>
      Effect.gen(function* () {
        const digestMochi = "1".repeat(64);
        const digestShared = "2".repeat(64);
        const digestDeleted = "3".repeat(64);

        const mochiManifest = makeManifest({
          id: "mochi",
          name: "Mochi",
          digest: digestMochi,
          updatedAt: "2026-04-02T00:00:00.000Z",
          updatedByEnvironmentId: envA,
        });
        const sharedOld = makeManifest({
          id: "shared",
          name: "Shared v1",
          digest: digestShared,
          updatedAt: "2026-04-01T00:00:00.000Z",
          updatedByEnvironmentId: envB,
        });
        const sharedRenamed = makeManifest({
          id: "shared",
          name: "Shared v2",
          digest: digestShared,
          updatedAt: "2026-04-02T00:00:00.000Z",
          updatedByEnvironmentId: envA,
        });
        const deletedActive = makeManifest({
          id: "retired",
          name: "Retired",
          digest: digestDeleted,
          updatedAt: "2026-04-01T00:00:00.000Z",
          updatedByEnvironmentId: envA,
        });
        const deletedTombstone = makeManifest({
          id: "retired",
          name: "Retired",
          digest: digestDeleted,
          updatedAt: "2026-04-02T05:00:00.000Z",
          deletedAt: "2026-04-02T05:00:00.000Z",
          updatedByEnvironmentId: envB,
        });

        const getPackCalls: Array<{
          readonly envId: EnvironmentId;
          readonly digest: BotPetDigest;
        }> = [];
        const syncApplyCalls: Array<{
          readonly envId: EnvironmentId;
          readonly manifestIds: ReadonlyArray<CustomBotPetId>;
          readonly packDigests: ReadonlyArray<BotPetDigest>;
        }> = [];

        const transport: ReconcileConnectedBotPetsTransport = {
          getPack: (environmentId, input) => {
            getPackCalls.push({ envId: environmentId, digest: input.digest! });
            const data: BotPetPackData = {
              manifest: mochiManifest,
              frames: { idle: sampleSvgBase64 },
            };
            return Effect.succeed(data);
          },
          syncApply: (environmentId, input) => {
            syncApplyCalls.push({
              envId: environmentId,
              manifestIds: input.payload.manifests.map((m) => m.id),
              packDigests: (input.payload.packs ?? []).map((p) => p.manifest.digest),
            });
            return Effect.succeed({
              changed: input.payload.manifests,
              snapshot: {
                packs: input.payload.manifests,
              },
              missingPacks: [],
            });
          },
        };

        const result = yield* reconcileConnectedBotPets({
          environments: [
            {
              environmentId: envA,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: {
                packs: [mochiManifest, sharedRenamed, deletedActive],
              },
            },
            {
              environmentId: envB,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: {
                packs: [sharedOld, deletedTombstone],
              },
            },
            {
              environmentId: envLegacy,
              capabilities: {},
              hasWritePermission: true,
              snapshot: {
                packs: [],
              },
            },
          ],
          transport,
        });

        expect(result.eligibleEnvironmentIds).toEqual([envA, envB]);
        expect(result.skippedEnvironmentIds).toEqual([envLegacy]);
        expect(result.failures).toEqual([]);
        // Only the missing digestMochi pack was fetched; digestShared was deduplicated and retired was a tombstone.
        expect(getPackCalls).toEqual([{ envId: envA, digest: BotPetDigest.make(digestMochi) }]);
        expect(result.transferredPackCount).toBe(1);

        const appliedA = syncApplyCalls.find((call) => call.envId === envA);
        const appliedB = syncApplyCalls.find((call) => call.envId === envB);
        expect(appliedA).toEqual({
          envId: envA,
          manifestIds: [CustomBotPetId.make("retired")],
          packDigests: [],
        });
        expect(appliedB?.manifestIds).toEqual(
          expect.arrayContaining([CustomBotPetId.make("shared"), CustomBotPetId.make("mochi")]),
        );
        expect(appliedB?.packDigests).toEqual([BotPetDigest.make(digestMochi)]);
      }),
  );

  it.effect(
    "routes getPack to the owning environment by petId when two pets share one digest and caps packCache at 64 entries",
    () =>
      Effect.gen(function* () {
        const envC = EnvironmentId.make("env-c");
        const sharedDigest = "9".repeat(64);
        const petA = makeManifest({
          id: "pet-a",
          name: "Pet A",
          digest: sharedDigest,
          updatedAt: "2026-04-02T00:00:00.000Z",
          updatedByEnvironmentId: envA,
        });
        const petB = makeManifest({
          id: "pet-b",
          name: "Pet B",
          digest: sharedDigest,
          updatedAt: "2026-04-02T01:00:00.000Z",
          updatedByEnvironmentId: envB,
        });

        const getPackCalls: Array<{ readonly envId: EnvironmentId; readonly id: CustomBotPetId }> =
          [];
        const packCache = new Map<BotPetDigest, BotPetPackData>();
        // Pre-fill 64 dummy entries so adding one more verifies eviction past 64.
        for (let i = 0; i < 64; i += 1) {
          const d = BotPetDigest.make(i.toString(16).padStart(64, "0"));
          packCache.set(d, {
            manifest: makeManifest({
              id: `cached-${i}`,
              digest: d,
              updatedAt: "2026-04-01T00:00:00.000Z",
            }),
            frames: { idle: sampleSvgBase64 },
          });
        }

        const result = yield* reconcileConnectedBotPets({
          environments: [
            {
              environmentId: envA,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [petA] },
            },
            {
              environmentId: envB,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [petB] },
            },
            {
              environmentId: envC,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [] },
            },
          ],
          packCache,
          transport: {
            getPack: (environmentId, input) => {
              getPackCalls.push({ envId: environmentId, id: input.id });
              // Only envA owns pet-a and only envB owns pet-b.
              if (
                (environmentId === envA && input.id === "pet-a") ||
                (environmentId === envB && input.id === "pet-b")
              ) {
                return Effect.succeed({
                  manifest: environmentId === envA ? petA : petB,
                  frames: { idle: sampleSvgBase64 },
                });
              }
              return Effect.fail(new BotPetError({ reason: "not_found", message: "not_found" }));
            },
            syncApply: (_environmentId, input) =>
              Effect.succeed({
                changed: input.payload.manifests,
                snapshot: { packs: input.payload.manifests },
                missingPacks: [],
              }),
          },
        });

        expect(result.failures).toEqual([]);
        // First fetch for pet-a must hit envA (its owner), not fail on a mismatched env.
        expect(getPackCalls[0]).toEqual({ envId: envA, id: CustomBotPetId.make("pet-a") });
        expect(packCache.size).toBe(64);
        expect(packCache.has(BotPetDigest.make(sharedDigest))).toBe(true);
      }),
  );

  it.effect(
    "deduplicates identical digests, sends at most one pack per syncApply call, separates pending vs read-only skips, and disambiguates duplicate IDs",
    () =>
      Effect.gen(function* () {
        expect(
          disambiguateCustomBotPetId(CustomBotPetId.make("mochi"), new Set(["mochi", "mochi-2"])),
        ).toBe("mochi-3");

        const envReadOnly = EnvironmentId.make("env-ro");
        const envPending = EnvironmentId.make("env-pending");
        const digestOne = "4".repeat(64);
        const digestTwo = "5".repeat(64);
        const pet1 = makeManifest({
          id: "clone-a",
          name: "Clone A",
          digest: digestOne,
          updatedAt: "2026-04-02T00:00:00.000Z",
        });
        const pet2 = makeManifest({
          id: "clone-b",
          name: "Clone B",
          digest: digestOne,
          updatedAt: "2026-04-02T00:01:00.000Z",
        });
        const pet3 = makeManifest({
          id: "unique-c",
          name: "Unique C",
          digest: digestTwo,
          updatedAt: "2026-04-02T00:02:00.000Z",
        });

        const syncApplyPayloads: Array<{
          readonly manifests: ReadonlyArray<CustomBotPetId>;
          readonly packCount: number;
        }> = [];

        const result = yield* reconcileConnectedBotPets({
          environments: [
            {
              environmentId: envA,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [pet1, pet2, pet3] },
            },
            {
              environmentId: envB,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [] },
            },
            {
              environmentId: envReadOnly,
              capabilities: { botPets: true },
              hasWritePermission: false,
              snapshot: { packs: [] },
            },
            {
              environmentId: envPending,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: undefined,
            },
          ],
          transport: {
            getPack: (_envId, input) =>
              Effect.succeed({
                manifest: input.digest === digestOne ? pet1 : pet3,
                frames: { idle: sampleSvgBase64 },
              }),
            syncApply: (_envId, input) => {
              syncApplyPayloads.push({
                manifests: input.payload.manifests.map((m) => m.id),
                packCount: input.payload.packs?.length ?? 0,
              });
              return Effect.succeed({
                changed: input.payload.manifests,
                snapshot: { packs: input.payload.manifests },
                missingPacks: [],
              });
            },
          },
        });

        // Permanent read-only env is in skippedEnvironmentIds but NOT pendingEnvironmentIds.
        expect(result.skippedEnvironmentIds).toEqual([envReadOnly, envPending]);
        expect(result.pendingEnvironmentIds).toEqual([envPending]);
        // 2 unique digests -> 2 syncApply RPC calls, each carrying at most 1 pack; clone-a & clone-b share one pack!
        expect(syncApplyPayloads).toHaveLength(2);
        expect(syncApplyPayloads.every((call) => call.packCount === 1)).toBe(true);
        expect(syncApplyPayloads[0]?.manifests).toEqual([
          CustomBotPetId.make("clone-a"),
          CustomBotPetId.make("clone-b"),
        ]);
        expect(syncApplyPayloads[1]?.manifests).toEqual([CustomBotPetId.make("unique-c")]);
        expect(result.transferredPackCount).toBe(2);
      }),
  );

  it.effect(
    "skips spritesheet manifests and tombstones for older servers without capabilities.botPetSpritesheet while syncing compatible packs",
    () =>
      Effect.gen(function* () {
        const envModern = EnvironmentId.make("env-modern");
        const envLegacyBotPets = EnvironmentId.make("env-legacy-bot-pets");
        const spriteDigest = "6".repeat(64);
        const retiredSpriteDigest = "7".repeat(64);
        const svgDigest = "8".repeat(64);

        const activeSprite = makeManifest({
          id: "hakimi",
          name: "Hakimi",
          format: "spritesheet",
          digest: spriteDigest,
          updatedAt: "2026-04-02T00:00:00.000Z",
          spriteLayout: { cols: 8, rows: 11 },
        });
        const retiredSprite = makeManifest({
          id: "old-sprite",
          name: "Old Sprite",
          format: "spritesheet",
          digest: retiredSpriteDigest,
          updatedAt: "2026-04-02T01:00:00.000Z",
          deletedAt: "2026-04-02T01:00:00.000Z",
          spriteLayout: { cols: 8, rows: 11 },
        });
        const svgPet = makeManifest({
          id: "mochi",
          name: "Mochi",
          format: "svg",
          digest: svgDigest,
          updatedAt: "2026-04-02T02:00:00.000Z",
        });

        const syncCallsByEnv = new Map<EnvironmentId, Array<CustomBotPetId>>();

        const result = yield* reconcileConnectedBotPets({
          environments: [
            {
              environmentId: envA,
              capabilities: { botPets: true, botPetSpritesheet: true },
              hasWritePermission: true,
              snapshot: { packs: [activeSprite, retiredSprite, svgPet] },
            },
            {
              environmentId: envLegacyBotPets,
              capabilities: { botPets: true },
              hasWritePermission: true,
              snapshot: { packs: [] },
            },
            {
              environmentId: envModern,
              capabilities: { botPets: true, botPetSpritesheet: true },
              hasWritePermission: true,
              snapshot: { packs: [] },
            },
          ],
          transport: {
            getPack: (_envId, input) => {
              const manifest = input.id === "hakimi" ? activeSprite : svgPet;
              return Effect.succeed({
                manifest,
                frames:
                  manifest.format === "spritesheet"
                    ? { idle: sampleSvgBase64, sheet: sampleSvgBase64 }
                    : { idle: sampleSvgBase64 },
              });
            },
            syncApply: (environmentId, input) => {
              if (
                environmentId === envLegacyBotPets &&
                input.payload.manifests.some((manifest) => manifest.format === "spritesheet")
              ) {
                return Effect.fail(
                  new BotPetError({ reason: "invalid", message: 'Expected "webp" | "svg"' }),
                );
              }
              const list = syncCallsByEnv.get(environmentId) ?? [];
              list.push(...input.payload.manifests.map((manifest) => manifest.id));
              syncCallsByEnv.set(environmentId, list);
              return Effect.succeed({
                changed: input.payload.manifests,
                snapshot: { packs: input.payload.manifests },
                missingPacks: [],
              });
            },
          },
        });

        expect(result.failures).toEqual([]);
        expect(syncCallsByEnv.get(envLegacyBotPets)).toEqual([CustomBotPetId.make("mochi")]);
        expect(syncCallsByEnv.get(envModern)).toEqual(
          expect.arrayContaining([
            CustomBotPetId.make("hakimi"),
            CustomBotPetId.make("old-sprite"),
            CustomBotPetId.make("mochi"),
          ]),
        );
      }),
  );
});
