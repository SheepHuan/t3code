import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_PET_PACK_STATES,
  BotPetDigest,
  BotPetPackManifest,
  BotPetStyle,
  CustomBotPetId,
  customBotPetStyle,
  detectCodexSpriteSheetGrid,
  isBotPetStyle,
  mergeBotPetManifests,
  parseCustomBotPetId,
  resolveEffectiveBotPetStyle,
  resolveSpriteSheetLookCell,
} from "./botPets.ts";
import { EnvironmentId, IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

const decodeBotPetStyle = Schema.decodeUnknownSync(BotPetStyle);
const decodeCustomBotPetId = Schema.decodeUnknownSync(CustomBotPetId);

function makeManifest(input: {
  readonly id: string;
  readonly name?: string;
  readonly digest?: string;
  readonly updatedAt: string;
  readonly deletedAt?: string | null;
  readonly updatedByEnvironmentId?: string;
}): BotPetPackManifest {
  return {
    id: CustomBotPetId.make(input.id),
    name: input.name ?? input.id,
    format: "svg",
    digest: BotPetDigest.make(input.digest ?? "a".repeat(64)),
    states: BOT_PET_PACK_STATES,
    sizeBytes: NonNegativeInt.make(512),
    updatedAt: IsoDateTime.make(input.updatedAt),
    deletedAt: input.deletedAt ? IsoDateTime.make(input.deletedAt) : null,
    ...(input.updatedByEnvironmentId
      ? { updatedByEnvironmentId: EnvironmentId.make(input.updatedByEnvironmentId) }
      : {}),
  };
}

describe("botPets contracts", () => {
  it("validates built-in and custom Bot pet styles while rejecting reserved or unsafe slugs", () => {
    expect(decodeBotPetStyle("hakimi")).toBe("hakimi");
    expect(decodeBotPetStyle("dewey")).toBe("dewey");
    expect(decodeBotPetStyle("pixel_cat")).toBe("pixel_cat");
    expect(decodeBotPetStyle("custom:hakimi")).toBe("custom:hakimi");
    expect(decodeBotPetStyle("custom:mochi-cat")).toBe("custom:mochi-cat");
    expect(isBotPetStyle("custom:mochi-2")).toBe(true);
    expect(parseCustomBotPetId(customBotPetStyle(CustomBotPetId.make("mochi-2")))).toBe("mochi-2");
    expect(parseCustomBotPetId("hakimi")).toBeNull();
    expect(parseCustomBotPetId("dewey")).toBeNull();
    expect(parseCustomBotPetId("pixel_cat")).toBeNull();

    for (const invalidId of ["dewey", "pixel_cat", "follow", "default", "../evil", "UPPER", ""]) {
      expect(() => decodeCustomBotPetId(invalidId)).toThrow();
      expect(isBotPetStyle(`custom:${invalidId}`)).toBe(false);
    }
  });

  it("resolves effective Bot pet style with explicit > per-env > global > env default > hakimi precedence", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envOverrides = { [envA]: "custom:mochi" as BotPetStyle };

    expect(
      resolveEffectiveBotPetStyle({
        explicitStyle: "pixel_cat",
        environmentId: envA,
        envOverrides,
        globalOverride: "dewey",
        envDefault: "custom:yuzu",
      }),
    ).toBe("pixel_cat");

    expect(
      resolveEffectiveBotPetStyle({
        environmentId: envA,
        envOverrides,
        globalOverride: "dewey",
        envDefault: "pixel_cat",
      }),
    ).toBe("custom:mochi");

    // Switching to envB without an env override falls through to global override, then env default.
    expect(
      resolveEffectiveBotPetStyle({
        environmentId: envB,
        envOverrides,
        globalOverride: "dewey",
        envDefault: "pixel_cat",
      }),
    ).toBe("dewey");

    expect(
      resolveEffectiveBotPetStyle({
        environmentId: envB,
        envOverrides,
        globalOverride: null,
        envDefault: "custom:yuzu",
      }),
    ).toBe("custom:yuzu");

    expect(resolveEffectiveBotPetStyle({})).toBe("hakimi");
  });

  it("merges Bot pet manifests via LWW with tombstones and content-hash deduplication", () => {
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);
    const local = [
      makeManifest({
        id: "mochi",
        digest: digestA,
        updatedAt: "2026-04-01T00:00:00.000Z",
        updatedByEnvironmentId: "env-a",
      }),
      makeManifest({
        id: "yuzu",
        digest: digestA,
        updatedAt: "2026-04-01T01:00:00.000Z",
        updatedByEnvironmentId: "env-a",
      }),
    ];
    const remote = [
      // Same content digest, newer metadata (rename) -> no missing blob download needed.
      makeManifest({
        id: "mochi",
        name: "Mochi II",
        digest: digestA,
        updatedAt: "2026-04-01T02:00:00.000Z",
        updatedByEnvironmentId: "env-b",
      }),
      // Tombstone wins over older active entry.
      makeManifest({
        id: "yuzu",
        digest: digestA,
        updatedAt: "2026-04-01T03:00:00.000Z",
        deletedAt: "2026-04-01T03:00:00.000Z",
        updatedByEnvironmentId: "env-b",
      }),
      // Brand new pack with unseen digest -> requested in missingFromLocal.
      makeManifest({
        id: "kuro",
        digest: digestB,
        updatedAt: "2026-04-01T04:00:00.000Z",
        updatedByEnvironmentId: "env-b",
      }),
    ];

    const result = mergeBotPetManifests(local, remote, new Set([digestA]));
    expect(result.changed.map((entry) => entry.id)).toEqual(["mochi", "yuzu"]);
    expect(result.merged.find((entry) => entry.id === "mochi")?.name).toBe("Mochi II");
    expect(result.merged.find((entry) => entry.id === "yuzu")?.deletedAt).toBe(
      "2026-04-01T03:00:00.000Z",
    );
    expect(result.missingFromLocal).toEqual([
      {
        id: CustomBotPetId.make("kuro"),
        digest: BotPetDigest.make(digestB),
      },
    ]);
  });

  it("detects Codex 8x9 and 8x11 sprite-sheet grids and maps 16 clockwise look directions", () => {
    expect(detectCodexSpriteSheetGrid(1536, 2288)).toEqual({ cols: 8, rows: 11 });
    expect(detectCodexSpriteSheetGrid(768, 1144)).toEqual({ cols: 8, rows: 11 });
    expect(detectCodexSpriteSheetGrid(1536, 1872)).toEqual({ cols: 8, rows: 9 });
    expect(detectCodexSpriteSheetGrid(128, 128)).toBeNull();
    expect(detectCodexSpriteSheetGrid(1535, 2288)).toBeNull();

    // v1 9-row sheets do not have cursor-tracking rows 9–10.
    expect(resolveSpriteSheetLookCell(100, 0, 9)).toBeNull();

    // v2 11-row sheets map clockwise from straight up (0° = row 9 col 0).
    expect(resolveSpriteSheetLookCell(0, -100, 11)).toEqual({ row: 9, col: 0 });
    expect(resolveSpriteSheetLookCell(100, 0, 11)).toEqual({ row: 9, col: 4 });
    expect(resolveSpriteSheetLookCell(0, 100, 11)).toEqual({ row: 10, col: 0 });
    expect(resolveSpriteSheetLookCell(-100, 0, 11)).toEqual({ row: 10, col: 4 });
    expect(resolveSpriteSheetLookCell(-100, -100, 11)).toEqual({ row: 10, col: 6 });
  });
});
