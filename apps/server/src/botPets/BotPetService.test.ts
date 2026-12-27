import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  BOT_PET_MAX_PACKS,
  BotPetDigest,
  BotPetError,
  BotPetName,
  CustomBotPetId,
  EnvironmentId,
  IsoDateTime,
  type BotPetPackFrames,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BotPetService from "./BotPetService.ts";
import { validateBotPetPackFrames } from "./botPetValidation.ts";
import { generateBotPetPackFromPhotoFile } from "./photoToPet.ts";

const isBotPetError = Schema.is(BotPetError);

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#f59e0b"/></svg>';
const VALID_SVG_ALT =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4" fill="#0ea5e9"/></svg>';

const toBase64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makeSolidTestPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawRows: Array<Buffer> = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0;
    for (let x = 0; x < width; x += 1) {
      const isBorder = x < 2 || y < 2 || x >= width - 2 || y >= height - 2;
      const offset = 1 + x * 4;
      row[offset] = isBorder ? 255 : 220;
      row[offset + 1] = isBorder ? 255 : 130;
      row[offset + 2] = isBorder ? 255 : 60;
      row[offset + 3] = 255;
    }
    rawRows.push(row);
  }
  const compressed = NodeZlib.deflateSync(Buffer.concat(rawRows));
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const makeBotPetLayer = (stateDir: string) => {
  const configLayer = ServerConfig.layerTest(stateDir, stateDir);
  const envLayer = ServerEnvironment.layerIdentity.pipe(Layer.provide(configLayer));
  return BotPetService.layer.pipe(
    Layer.provide(Layer.mergeAll(configLayer, envLayer)),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
};

describe("botPetValidation & photoToPet", () => {
  it("rejects unsafe SVG constructs, animated WebP frames, and oversized payloads", () => {
    const unsafeSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><circle cx="12" cy="12" r="4"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"><animate attributeName="r" from="4" to="8"/></circle></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><a href="https://evil.example"><circle cx="12" cy="12" r="4"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="4"/></svg>',
    ];

    for (const bad of unsafeSvgs) {
      expect(() => validateBotPetPackFrames("svg", { idle: toBase64(bad) })).toThrow();
    }

    const animatedWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.alloc(4),
      Buffer.from("WEBPVP8X", "ascii"),
      Buffer.from([
        0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x7f, 0x00, 0x00, 0x7f, 0x00, 0x00,
      ]),
      Buffer.from("ANIM", "ascii"),
      Buffer.alloc(10),
    ]);
    animatedWebp.writeUInt32LE(animatedWebp.byteLength - 8, 4);
    expect(() =>
      validateBotPetPackFrames("webp", { idle: animatedWebp.toString("base64") }),
    ).toThrow();

    const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><!-- ${"a".repeat(170_000)} --></svg>`;
    expect(() => validateBotPetPackFrames("svg", { idle: toBase64(oversizedSvg) })).toThrow();
  });

  it.effect(
    "generates a validated 5-state static pixel-art SVG pack from a PNG photo offline",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-botpet-photo-" });
        const photoPath = path.join(dir, "pet.png");
        yield* fs.writeFile(photoPath, makeSolidTestPng(16, 16));

        const generated = generateBotPetPackFromPhotoFile(photoPath, "pixel");
        expect(generated.format).toBe("svg");
        const validated = validateBotPetPackFrames(generated.format, generated.frames);
        expect(validated.states).toEqual(["idle", "working", "attention", "stuck", "celebrate"]);
        expect(validated.sizeBytes).toBeGreaterThan(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotPetService", () => {
  it.effect(
    "upserts, retrieves, enforces pack cap, tombstones deletes, and deduplicates remote sync",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dirA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-botpet-a-" });
        const dirB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-botpet-b-" });

        const frames: BotPetPackFrames = {
          idle: toBase64(VALID_SVG),
          working: toBase64(VALID_SVG_ALT),
        };

        const created = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          const manifest = yield* service.upsert({
            id: CustomBotPetId.make("mochi"),
            name: BotPetName.make("Mochi"),
            format: "svg",
            frames,
          });
          const pack = yield* service.getPack({ id: manifest.id, digest: manifest.digest });
          return { manifest, pack };
        }).pipe(Effect.provide(makeBotPetLayer(dirA)));

        expect(created.manifest.states).toEqual(["idle", "working"]);
        expect(created.pack.frames.idle).toBe(frames.idle);

        const missingResult = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          return yield* service.applyRemoteSync(
            { manifests: [created.manifest] },
            EnvironmentId.make("env-a"),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));

        expect(missingResult.missingPacks).toEqual([
          { id: created.manifest.id, digest: created.manifest.digest },
        ]);

        const tamperedError = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          return yield* Effect.flip(
            service.applyRemoteSync({
              manifests: [{ ...created.manifest, digest: BotPetDigest.make("f".repeat(64)) }],
              packs: [
                {
                  manifest: { ...created.manifest, digest: BotPetDigest.make("f".repeat(64)) },
                  frames,
                },
              ],
            }),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));
        expect(isBotPetError(tamperedError)).toBe(true);
        expect(tamperedError.reason).toBe("invalid");

        const synced = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          return yield* service.applyRemoteSync(
            {
              manifests: [created.manifest],
              packs: [created.pack],
            },
            EnvironmentId.make("env-a"),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));

        expect(synced.missingPacks).toEqual([]);
        expect(synced.changed.map((pack) => pack.id)).toEqual([CustomBotPetId.make("mochi")]);

        const deletedManifest = {
          ...created.manifest,
          updatedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
          deletedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
        };
        const afterDelete = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          const stored = yield* service.getPack({ id: CustomBotPetId.make("mochi") });
          expect(stored.manifest.digest).toBe(created.manifest.digest);
          yield* service.applyRemoteSync({ manifests: [deletedManifest] });
          return yield* service.snapshot;
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));

        expect(afterDelete.packs.find((pack) => pack.id === "mochi")?.deletedAt).toBe(
          "2099-01-01T00:00:00.000Z",
        );

        const limitError = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          for (let i = 0; i < BOT_PET_MAX_PACKS; i += 1) {
            yield* service.upsert({
              id: CustomBotPetId.make(`pet-${i}`),
              name: BotPetName.make(`Pet ${i}`),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG) },
            });
          }
          return yield* Effect.flip(
            service.upsert({
              id: CustomBotPetId.make("pet-overflow"),
              name: BotPetName.make("Overflow"),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG) },
            }),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));

        expect(isBotPetError(limitError)).toBe(true);
        expect(limitError.reason).toBe("limit_reached");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
