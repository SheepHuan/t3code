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
  type BotPetPackManifest,
  type BotPetSyncPayload,
  type BotPetSyncResult,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
import * as TestClock from "effect/testing/TestClock";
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

        const deleteIso = IsoDateTime.make(
          DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(created.manifest.updatedAt), { minutes: 1 }),
          ),
        );
        const deletedManifest = {
          ...created.manifest,
          updatedAt: deleteIso,
          deletedAt: deleteIso,
        };
        const afterDelete = yield* Effect.gen(function* () {
          const service = yield* BotPetService.BotPetService;
          const stored = yield* service.getPack({ id: CustomBotPetId.make("mochi") });
          expect(stored.manifest.digest).toBe(created.manifest.digest);
          yield* service.applyRemoteSync({ manifests: [deletedManifest] });
          return yield* service.snapshot;
        }).pipe(Effect.provide(makeBotPetLayer(dirB)));

        expect(afterDelete.packs.find((pack) => pack.id === "mochi")?.deletedAt).toBe(deleteIso);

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

  it.effect(
    "enforces createOnly and optimistic concurrency guards (expectedUpdatedAt / expectedDigest)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-conflict-" });
        yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          const first = yield* svc.upsert({
            id: CustomBotPetId.make("mochi"),
            name: BotPetName.make("Mochi"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
            createOnly: true,
          });

          // Second createOnly with same ID fails with conflict instead of silently overwriting.
          const createConflict = yield* Effect.flip(
            svc.upsert({
              id: CustomBotPetId.make("mochi"),
              name: BotPetName.make("Mochi 2"),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG_ALT) },
              createOnly: true,
            }),
          );
          expect(isBotPetError(createConflict)).toBe(true);
          expect(createConflict.reason).toBe("conflict");

          // Valid concurrent update advances updatedAt and digest.
          const updated = yield* svc.upsert({
            id: CustomBotPetId.make("mochi"),
            name: BotPetName.make("Mochi v2"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG_ALT) },
            expectedUpdatedAt: first.updatedAt,
            expectedDigest: first.digest,
          });
          expect(updated.name).toBe("Mochi v2");

          // Stale edit carrying old updatedAt / digest is rejected with conflict.
          const staleConflict = yield* Effect.flip(
            svc.upsert({
              id: CustomBotPetId.make("mochi"),
              name: BotPetName.make("Stale Rename"),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG) },
              expectedUpdatedAt: first.updatedAt,
              expectedDigest: first.digest,
            }),
          );
          expect(isBotPetError(staleConflict)).toBe(true);
          expect(staleConflict.reason).toBe("conflict");
        }).pipe(Effect.provide(makeBotPetLayer(dir)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses mutating writes when blobs directory fails enumeration instead of wiping existing catalog",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-blobs-err-" });
        const botPetsDir = path.join(dir, "userdata", "bot-pets");
        const blobsDir = path.join(botPetsDir, "blobs");

        yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          yield* svc.upsert({
            id: CustomBotPetId.make("keeper"),
            name: BotPetName.make("Keeper"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });
        }).pipe(Effect.provide(makeBotPetLayer(dir)));

        // Replace blobs dir with a regular file so readdirSync throws ENOTDIR.
        const backupBlobsDir = path.join(botPetsDir, "blobs-backup");
        yield* fs.rename(blobsDir, backupBlobsDir);
        yield* fs.writeFileString(blobsDir, "not-a-directory");

        const storageErr = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          return yield* Effect.flip(
            svc.upsert({
              id: CustomBotPetId.make("another"),
              name: BotPetName.make("Another"),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG_ALT) },
            }),
          );
        }).pipe(Effect.provide(Layer.fresh(makeBotPetLayer(dir))));

        expect(isBotPetError(storageErr)).toBe(true);
        expect(storageErr.reason).toBe("storage");

        // Restore blobs directory and confirm the existing pet was preserved intact.
        yield* fs.remove(blobsDir);
        yield* fs.rename(backupBlobsDir, blobsDir);
        const restored = BotPetService.readCatalogSync(botPetsDir, { strict: true });
        expect(restored.packs.map((pack) => pack.id)).toEqual([CustomBotPetId.make("keeper")]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects unparseable or far-future timestamps and self-heals corrupted on-disk blobs during sync",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-ts-heal-" });
        const botPetsDir = path.join(dir, "userdata", "bot-pets");

        const created = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          const manifest = yield* svc.upsert({
            id: CustomBotPetId.make("mochi"),
            name: BotPetName.make("Mochi"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
            // Skewed client-supplied updatedAt must be ignored on normal RPC upsert.
            updatedAt: IsoDateTime.make("not-a-date"),
          });
          const pack = yield* svc.getPack({ id: manifest.id, digest: manifest.digest });
          return { manifest, pack };
        }).pipe(Effect.provide(makeBotPetLayer(dir)));

        expect(Number.isFinite(Date.parse(created.manifest.updatedAt))).toBe(true);
        expect(created.manifest.updatedAt).not.toBe("not-a-date");

        // Remote sync rejects unparseable and far-future timestamps.
        const badDateErr = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          return yield* Effect.flip(
            svc.applyRemoteSync({
              manifests: [{ ...created.manifest, updatedAt: IsoDateTime.make("not-a-date") }],
            }),
          );
        }).pipe(Effect.provide(Layer.fresh(makeBotPetLayer(dir))));
        expect(isBotPetError(badDateErr)).toBe(true);
        expect(badDateErr.reason).toBe("invalid");

        const futureDateErr = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          return yield* Effect.flip(
            svc.applyRemoteSync({
              manifests: [
                { ...created.manifest, updatedAt: IsoDateTime.make("2099-01-01T00:00:00.000Z") },
              ],
            }),
          );
        }).pipe(Effect.provide(Layer.fresh(makeBotPetLayer(dir))));
        expect(isBotPetError(futureDateErr)).toBe(true);
        expect(futureDateErr.reason).toBe("invalid");

        // Tamper with the stored SVG frame using equal-length corrupted bytes.
        const idlePath = path.join(botPetsDir, "blobs", created.manifest.digest, "idle.svg");
        const originalBytes = yield* fs.readFile(idlePath);
        const corruptedBytes = new Uint8Array(originalBytes);
        corruptedBytes[corruptedBytes.length - 8] = 0x58;
        yield* fs.writeFile(idlePath, corruptedBytes);

        // First sync pass detects hash mismatch and requests the pack for self-healing.
        const healCheck = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          return yield* svc.applyRemoteSync({ manifests: [created.manifest] });
        }).pipe(Effect.provide(Layer.fresh(makeBotPetLayer(dir))));
        expect(healCheck.missingPacks).toEqual([
          { id: created.manifest.id, digest: created.manifest.digest },
        ]);

        // Second sync pass with valid inline pack atomically replaces the corrupt directory.
        const healed = yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          const res = yield* svc.applyRemoteSync({
            manifests: [created.manifest],
            packs: [created.pack],
          });
          const reloaded = yield* svc.getPack({
            id: created.manifest.id,
            digest: created.manifest.digest,
          });
          return { res, reloaded };
        }).pipe(Effect.provide(Layer.fresh(makeBotPetLayer(dir))));
        expect(healed.res.missingPacks).toEqual([]);
        expect(healed.reloaded.frames.idle).toBe(created.pack.frames.idle);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains more than 64 deletion tombstones so a reconnecting offline peer cannot resurrect a deleted pet",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-tombstones-" });
        const svcLayer = makeBotPetLayer(dir);

        yield* Effect.gen(function* () {
          const svc = yield* BotPetService.BotPetService;
          const victim = yield* svc.upsert({
            id: CustomBotPetId.make("victim-pet"),
            name: BotPetName.make("Victim"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });
          const victimPack = yield* svc.getPack({ id: victim.id, digest: victim.digest });
          yield* svc.delete({ id: victim.id });

          // Churn 70 more pets (exceeding the legacy 64 tombstone limit).
          for (let i = 0; i < 70; i += 1) {
            const id = CustomBotPetId.make(`churn-${i}`);
            yield* svc.upsert({
              id,
              name: BotPetName.make(`Churn ${i}`),
              format: "svg",
              frames: { idle: toBase64(VALID_SVG) },
            });
            yield* svc.delete({ id });
          }

          // Stale offline peer tries to sync back the old victim pet -> tombstone blocks resurrection.
          yield* svc.applyRemoteSync({
            manifests: [victim],
            packs: [victimPack],
          });
          const snap = yield* svc.snapshot;
          const found = snap.packs.find((pack) => pack.id === "victim-pet");
          expect(found?.deletedAt).not.toBeNull();
        }).pipe(Effect.provide(svcLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "BotPetSync retries when a peer pack download fails transiently instead of marking synced",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dirA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-retry-a-" });
        const dirB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-retry-b-" });
        const peerEnvId = EnvironmentId.make("env-peer-retry-b");
        const layerB = Layer.fresh(makeBotPetLayer(dirB));

        const remotePack = yield* Effect.gen(function* () {
          const svcB = yield* BotPetService.BotPetService;
          const manifest = yield* svcB.upsert({
            id: CustomBotPetId.make("remote-cat"),
            name: BotPetName.make("Remote Cat"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });
          return yield* svcB.getPack({ id: manifest.id, digest: manifest.digest });
        }).pipe(Effect.provide(layerB));

        let packDownloadAttempts = 0;
        const firstAttemptDone = yield* Deferred.make<void>();
        const secondAttemptDone = yield* Deferred.make<void>();
        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (request.method === "POST" && url.pathname === "/peer/bot-pets/sync") {
              const result: BotPetSyncResult = {
                changed: [],
                snapshot: { packs: [remotePack.manifest] },
                missingPacks: [],
              };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(result), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (
              request.method === "GET" &&
              url.pathname ===
                `/peer/bot-pets/pack/${remotePack.manifest.id}/${remotePack.manifest.digest}`
            ) {
              packDownloadAttempts += 1;
              if (packDownloadAttempts === 1) {
                yield* Deferred.succeed(firstAttemptDone, undefined);
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("Temporary failure", { status: 500 }),
                );
              }
              yield* Deferred.succeed(secondAttemptDone, undefined);
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(remotePack), {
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
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local-retry-a")),
          getDescriptor: Effect.succeed({ environmentId: EnvironmentId.make("env-local-retry-a") }),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

        const syncLayer = BotPetSync.layer.pipe(
          Layer.provideMerge(Layer.fresh(makeBotPetLayer(dirA))),
          Layer.provideMerge(peerLinksStub),
          Layer.provideMerge(envStub),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, mockHttpClient)),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const svcA = yield* BotPetService.BotPetService;
            const sync = yield* BotPetSync.BotPetSync;
            yield* sync.start;
            // Wait for the initial forked sync to reach and fail the pack download (HTTP 500).
            yield* Deferred.await(firstAttemptDone);
            for (let i = 0; i < 8; i += 1) yield* Effect.yieldNow;
            expect(packDownloadAttempts).toBe(1);
            expect((yield* svcA.snapshot).packs).toEqual([]);

            // Advance past the 3s first retry delay; scheduler must retry and succeed.
            yield* TestClock.adjust("3 seconds");
            yield* Deferred.await(secondAttemptDone);
            // Wait for the second attempt's applyRemoteSync to publish the downloaded pet.
            yield* svcA.changes.pipe(
              Stream.filter((snap) => snap.packs.some((pack) => pack.id === "remote-cat")),
              Stream.take(1),
              Stream.runDrain,
            );
            expect(packDownloadAttempts).toBe(2);
            expect((yield* svcA.snapshot).packs.map((pack) => pack.id)).toEqual([
              CustomBotPetId.make("remote-cat"),
            ]);
          }),
        ).pipe(Effect.provide(syncLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates, persists, reads back, and rejects invalid Codex spritesheet packs", () =>
    Effect.gen(function* () {
      const makeStaticWebp = (width: number, height: number, animated = false): string => {
        const vp8x = Buffer.alloc(10);
        vp8x[0] = animated ? 0x02 : 0x00;
        const w = width - 1;
        const h = height - 1;
        vp8x[4] = w & 0xff;
        vp8x[5] = (w >> 8) & 0xff;
        vp8x[6] = (w >> 16) & 0xff;
        vp8x[7] = h & 0xff;
        vp8x[8] = (h >> 8) & 0xff;
        vp8x[9] = (h >> 16) & 0xff;
        const chunk = Buffer.concat([Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8x]);
        const riffSize = Buffer.alloc(4);
        riffSize.writeUInt32LE(4 + chunk.byteLength, 0);
        return Buffer.concat([Buffer.from("RIFF"), riffSize, Buffer.from("WEBP"), chunk]).toString(
          "base64",
        );
      };

      const idleWebp = makeStaticWebp(128, 128);
      const v2Sheet = makeStaticWebp(1536, 2288);
      const badGridSheet = makeStaticWebp(512, 512);
      const animatedSheet = makeStaticWebp(1536, 2288, true);

      const validated = validateBotPetPackFrames("spritesheet", {
        idle: idleWebp,
        sheet: v2Sheet,
      });
      expect(validated.spriteLayout).toEqual({ cols: 8, rows: 11 });
      expect(validated.states).toEqual(["idle", "working", "attention", "stuck", "celebrate"]);

      expect(() =>
        validateBotPetPackFrames("spritesheet", { idle: idleWebp, sheet: badGridSheet }),
      ).toThrow(BotPetError);
      expect(() =>
        validateBotPetPackFrames("spritesheet", { idle: idleWebp, sheet: animatedSheet }),
      ).toThrow(BotPetError);
      expect(() => validateBotPetPackFrames("webp", { idle: idleWebp, sheet: v2Sheet })).toThrow(
        BotPetError,
      );

      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-sprite-" });
      const layer = makeBotPetLayer(dir);

      const roundTrip = yield* Effect.gen(function* () {
        const svc = yield* BotPetService.BotPetService;
        const manifest = yield* svc.upsert({
          id: CustomBotPetId.make("hakimi"),
          name: BotPetName.make("Hakimi"),
          format: "spritesheet",
          frames: { idle: idleWebp, sheet: v2Sheet },
        });
        const loaded = yield* svc.getPack({ id: manifest.id, digest: manifest.digest });
        return { manifest, loaded };
      }).pipe(Effect.provide(layer));

      expect(roundTrip.manifest.format).toBe("spritesheet");
      expect(roundTrip.manifest.spriteLayout).toEqual({ cols: 8, rows: 11 });
      expect(roundTrip.loaded.frames.idle).toBe(idleWebp);
      expect(roundTrip.loaded.frames.sheet).toBe(v2Sheet);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "BotPetSync omits spritesheet manifests for peers without capabilities.botPetSpritesheet while syncing compatible packs",
    () =>
      Effect.gen(function* () {
        const makeStaticWebp = (width: number, height: number): string => {
          const vp8x = Buffer.alloc(10);
          const w = width - 1;
          const h = height - 1;
          vp8x[4] = w & 0xff;
          vp8x[5] = (w >> 8) & 0xff;
          vp8x[6] = (w >> 16) & 0xff;
          vp8x[7] = h & 0xff;
          vp8x[8] = (h >> 8) & 0xff;
          vp8x[9] = (h >> 16) & 0xff;
          const chunk = Buffer.concat([Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8x]);
          const riffSize = Buffer.alloc(4);
          riffSize.writeUInt32LE(4 + chunk.byteLength, 0);
          return Buffer.concat([
            Buffer.from("RIFF"),
            riffSize,
            Buffer.from("WEBP"),
            chunk,
          ]).toString("base64");
        };

        const fs = yield* FileSystem.FileSystem;
        const dirA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-pet-compat-a-" });
        const peerEnvId = EnvironmentId.make("env-peer-legacy-bot-pets");
        const sentManifestIds: Array<string> = [];

        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            if (request.method === "POST" && url.pathname === "/peer/bot-pets/sync") {
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const parsed = JSON.parse(rawBody) as {
                readonly manifests: ReadonlyArray<BotPetPackManifest>;
              };
              if (parsed.manifests.some((manifest) => manifest.format === "spritesheet")) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response('Expected "webp" | "svg"', { status: 400 }),
                );
              }
              sentManifestIds.push(...parsed.manifests.map((manifest) => manifest.id));
              const result: BotPetSyncResult = {
                changed: [...parsed.manifests],
                snapshot: { packs: [...parsed.manifests] },
                missingPacks: [],
              };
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
          names: Effect.succeed([{ environmentId: peerEnvId, name: "Legacy Peer" }]),
          resolve: () =>
            Effect.succeed({
              environmentId: peerEnvId,
              url: "http://peer-legacy.local",
              capabilities: { botPets: true },
            }),
          peerHttpClient: Effect.succeed(mockHttpClient),
        } as unknown as PeerLinks.PeerLinks["Service"]);

        const envStub = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local-compat-a")),
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env-local-compat-a"),
          }),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

        const syncLayer = BotPetSync.layer.pipe(
          Layer.provideMerge(Layer.fresh(makeBotPetLayer(dirA))),
          Layer.provideMerge(peerLinksStub),
          Layer.provideMerge(envStub),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, mockHttpClient)),
        );

        yield* Effect.gen(function* () {
          const svcA = yield* BotPetService.BotPetService;
          const sync = yield* BotPetSync.BotPetSync;
          yield* svcA.upsert({
            id: CustomBotPetId.make("hakimi"),
            name: BotPetName.make("Hakimi"),
            format: "spritesheet",
            frames: { idle: makeStaticWebp(128, 128), sheet: makeStaticWebp(1536, 2288) },
          });
          yield* svcA.upsert({
            id: CustomBotPetId.make("mochi"),
            name: BotPetName.make("Mochi"),
            format: "svg",
            frames: { idle: toBase64(VALID_SVG) },
          });

          yield* sync.syncWithPeer(peerEnvId);
          expect(sentManifestIds).toEqual(["mochi"]);
        }).pipe(Effect.provide(syncLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
