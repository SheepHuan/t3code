import { describe, expect, it } from "@effect/vitest";
import {
  BOT_PET_PACK_STATES,
  BotPetDigest,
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
  readonly digest: string;
  readonly updatedAt: string;
  readonly deletedAt?: string | null;
  readonly updatedByEnvironmentId?: EnvironmentId;
}): BotPetPackManifest {
  return {
    id: CustomBotPetId.make(input.id),
    name: input.name ?? input.id,
    format: "svg",
    digest: BotPetDigest.make(input.digest),
    states: BOT_PET_PACK_STATES,
    sizeBytes: NonNegativeInt.make(256),
    updatedAt: IsoDateTime.make(input.updatedAt),
    deletedAt: input.deletedAt ? IsoDateTime.make(input.deletedAt) : null,
    ...(input.updatedByEnvironmentId
      ? { updatedByEnvironmentId: input.updatedByEnvironmentId }
      : {}),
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
});
