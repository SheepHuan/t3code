import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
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
  type BotPetSyncPayload,
  type BotPetSyncResult,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestConsole from "effect/testing/TestConsole";

import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isPeerRoute } from "../peer/noiseTrust.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as BotPetService from "./BotPetService.ts";
import * as BotPetSync from "./BotPetSync.ts";
import { validateBotPetPackFrames } from "./botPetValidation.ts";
import { decodePngBytes, generateBotPetPackFromPhotoFile } from "./photoToPet.ts";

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

  it("blocks DTD/XXE prologs, XML namespaces, inline styles, and character entity bypasses in SVG", () => {
    const payloads = [
      '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY lol "lol">]><?x ?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><s:script>alert(1)</s:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><s:animate attributeName="x" repeatCount="indefinite"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>&#64;keyframes a{}</style><circle cx="12" cy="12" r="8"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><a href="&#106;avascript:alert(1)"><circle cx="12" cy="12" r="8"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" style="animation: spin 1s infinite"/></svg>',
    ];
    for (const payload of payloads) {
      expect(() => validateBotPetPackFrames("svg", { idle: toBase64(payload) })).toThrow(
        BotPetError,
      );
    }
  });

  it("rejects PNG decompression bombs via inflateSync maxOutputLength", () => {
    // 4x4 RGBA expects 4 * (4 * 4 + 1) = 68 bytes, but deflate payload expands to 64 KB.
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const hugeCompressed = NodeZlib.deflateSync(Buffer.alloc(64 * 1024));
    const bombPng = Buffer.concat([
      signature,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", hugeCompressed),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngBytes(bombPng)).toThrow(BotPetError);
  });

  it.effect("allows bot-pet peer sync routes on direct Noise and SSH-bridged paths", () =>
    Effect.sync(() => {
      const digest = "a".repeat(64);
      expect(isPeerRoute("POST", "/peer/bot-pets/sync")).toBe(true);
      expect(isPeerRoute("GET", `/peer/bot-pets/pack/mochi-cat/${digest}`)).toBe(true);
      expect(isPeerRoute("POST", "/api/ssh-bridge/bridge1234/peer/bot-pets/sync")).toBe(true);
      expect(
        isPeerRoute("GET", `/api/ssh-bridge/bridge1234/peer/bot-pets/pack/mochi-cat/${digest}`),
      ).toBe(true);
      expect(isPeerRoute("GET", "/peer/bot-pets/pack/BAD_ID/not-a-digest")).toBe(false);
    }),
  );

  it.effect(
    "refuses to wipe existing pets when .catalog.json is corrupt and rejects mismatched synced metadata without leaking blobs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-corrupt-" });
        const botPetsDir = path.join(dir, "userdata", "bot-pets");
        const manifest = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          return yield* service.upsert({
            id: CustomBotPetId.make("keeper"),
            name: BotPetName.make("Keeper"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });
        }).pipe(Effect.provide(makeBotPetLayer(dir)));

        // Reject mismatched format in applyRemoteSync and ensure no unreferenced blob directory is left behind.
        const mismatchErr = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          const altValidated = validateBotPetPackFrames("svg", { idle: toBase64(VALID_SVG_ALT) });
          return yield* Effect.flip(
            service.applyRemoteSync({
              manifests: [
                {
                  ...manifest,
                  id: CustomBotPetId.make("spoof"),
                  format: "webp",
                  digest: altValidated.digest,
                  sizeBytes: altValidated.sizeBytes,
                  states: [...altValidated.states],
                },
              ],
              packs: [
                {
                  manifest: {
                    ...manifest,
                    id: CustomBotPetId.make("spoof"),
                    format: "svg",
                    digest: altValidated.digest,
                    sizeBytes: altValidated.sizeBytes,
                    states: [...altValidated.states],
                  },
                  frames: altValidated.canonicalFrames,
                },
              ],
            }),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dir)));
        expect(isBotPetError(mismatchErr)).toBe(true);
        expect(mismatchErr.reason).toBe("invalid");
        const blobsAfterMismatch = yield* fs.readDirectory(path.join(botPetsDir, "blobs"));
        expect(blobsAfterMismatch).toEqual([manifest.digest]);

        // Corrupt .catalog.json and verify mutating calls refuse to wipe existing blobs.
        yield* fs.writeFileString(path.join(botPetsDir, ".catalog.json"), "{ not valid json");
        const corruptErr = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          return yield* Effect.flip(
            service.upsert({
              id: CustomBotPetId.make("new-pet"),
              name: BotPetName.make("New"),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG_ALT) },
            }),
          );
        }).pipe(Effect.provide(makeBotPetLayer(dir)));
        expect(isBotPetError(corruptErr)).toBe(true);
        expect(corruptErr.reason).toBe("storage");
        expect(yield* fs.exists(path.join(botPetsDir, "blobs", manifest.digest))).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "BotPetSync pushes one pack per POST and does not double-upload across follow-up diff",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dirA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-sync-a-" });
        const dirB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-sync-b-" });
        const peerEnvId = EnvironmentId.make("env-peer-b");

        const layerB = Layer.fresh(makeBotPetLayer(dirB));
        const postPackCounts: Array<number> = [];

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (request.method === "POST" && url.pathname === "/peer/bot-pets/sync") {
              const bodyBytes =
                request.body._tag === "Uint8Array"
                  ? request.body.body
                  : new TextEncoder().encode("{}");
              const payload = JSON.parse(new TextDecoder().decode(bodyBytes)) as BotPetSyncPayload;
              postPackCounts.push(payload.packs?.length ?? 0);
              const result: BotPetSyncResult = yield* Effect.gen(function* () {
                const svcB = yield* BotPetService.BotPetService;
                return yield* svcB.applyRemoteSync(payload, EnvironmentId.make("env-local-a"));
              }).pipe(Effect.provide(layerB), Effect.orDie);
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(result), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
          }),
        );

        const peerLinksStub = Layer.succeed(PeerLinks.PeerLinks, {
          names: Effect.succeed([{ environmentId: peerEnvId, name: "Peer B" }]),
          resolve: () =>
            Effect.succeed({
              environmentId: peerEnvId,
              url: "http://peer-b.local",
              capabilities: { botPets: true },
            }),
          peerHttpClient: Effect.succeed(mockHttpClient),
        } as unknown as PeerLinks.PeerLinks["Service"]);

        const envStub = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local-a")),
          getDescriptor: Effect.succeed({ environmentId: EnvironmentId.make("env-local-a") }),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

        const syncLayer = BotPetSync.layer.pipe(
          Layer.provideMerge(makeBotPetLayer(dirA)),
          Layer.provideMerge(peerLinksStub),
          Layer.provideMerge(envStub),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, mockHttpClient)),
        );

        yield* Effect.gen(function* () {
          const svcA = yield* BotPetService.BotPetService;
          const sync = yield* BotPetSync.BotPetSync;
          yield* svcA.upsert({
            id: CustomBotPetId.make("pet-one"),
            name: BotPetName.make("Pet One"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });
          yield* svcA.upsert({
            id: CustomBotPetId.make("pet-two"),
            name: BotPetName.make("Pet Two"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG_ALT) },
          });
          yield* sync.syncWithPeer(peerEnvId);
        }).pipe(Effect.provide(syncLayer));

        // 1 manifest exchange (0 packs) + 2 single-pack pushes (1 pack each), zero redundant double-upload.
        expect(postPackCounts).toEqual([0, 1, 1]);

        const snapshotB = yield* Effect.gen(function* () {
          const svcB = yield* BotPetService.BotPetService;
          return yield* svcB.snapshot;
        }).pipe(Effect.provide(layerB));
        expect(snapshotB.packs.map((pack) => pack.id)).toEqual([
          CustomBotPetId.make("pet-one"),
          CustomBotPetId.make("pet-two"),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cli bot-pet honors T3CODE_HOME and refuses to overwrite malformed settings.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-cli-" });
      const settingsPath = path.join(dir, "userdata", "settings.json");
      yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({ botName: "KeepMe", enableProviderUpdateChecks: false }, null, 2),
      );

      const runCli = (args: ReadonlyArray<string>) =>
        Command.runWith(cli, { version: "0.0.0" })(args).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              NetService.layer,
              FetchHttpClient.layer,
              TestConsole.layer,
              ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_HOME: dir })),
            ),
          ),
        );

      yield* runCli(["bot-pet", "select", "pixel_cat"]);
      const updated = JSON.parse(yield* fs.readFileString(settingsPath)) as Record<string, unknown>;
      expect(updated.botPetStyle).toBe("pixel_cat");
      expect(updated.botName).toBe("KeepMe");

      // Corrupt settings.json and verify select fails instead of wiping existing content.
      yield* fs.writeFileString(settingsPath, "{ broken json");
      const exit = yield* Effect.exit(runCli(["bot-pet", "select", "dewey"]));
      expect(exit._tag).toBe("Failure");
      expect(yield* fs.readFileString(settingsPath)).toBe("{ broken json");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("changes stream delivers updates published immediately after subscription", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-changes-" });
      yield* Effect.gen(function* () {
        const svc = yield* BotPetService.BotPetService;
        const collected = yield* svc.changes.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        // Yield briefly so the subscriber registers on snapshotPubSub.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* svc.upsert({
          id: CustomBotPetId.make("live-pet"),
          name: BotPetName.make("Live Pet"),
          format: "svg",
          frames: { idle: toBase64(VALID_SVG) },
        });
        const snapshots = yield* Fiber.join(collected);
        expect(snapshots).toHaveLength(2);
        expect(snapshots[0]?.packs).toEqual([]);
        expect(snapshots[1]?.packs.map((pack) => pack.id)).toEqual([
          CustomBotPetId.make("live-pet"),
        ]);
      }).pipe(Effect.provide(makeBotPetLayer(dir)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
