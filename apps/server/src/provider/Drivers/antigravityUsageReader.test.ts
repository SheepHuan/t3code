import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";

import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  encodeAntigravityUsageCacheChunks,
  isLegacyAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            4,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-neon-h"),
                ...protoBytes(4, [...protoNumber(2, 20), ...protoText(11, "response-h")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            6,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-helium"),
                ...protoBytes(4, [...protoNumber(2, 30), ...protoText(11, "response-helium")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            7,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-neon-xhigh"),
                ...protoBytes(4, [...protoNumber(2, 25), ...protoText(11, "response-neon")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            8,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-helium-minimal"),
                ...protoBytes(4, [
                  ...protoNumber(2, 10),
                  ...protoText(11, "response-helium-minimal"),
                ]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            9,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "qwen-max"),
                ...protoBytes(4, [...protoNumber(2, 10), ...protoText(11, "response-qwen-max")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ["gemini-4-neon-h", "gemini-4-neon"],
          ["gemini-4-helium", "gemini-helium"],
          ["gemini-neon-xhigh", "gemini-4-neon"],
          ["gemini-helium-minimal", "gemini-helium"],
          ["qwen-max", undefined],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
        "gemini-4-neon": { input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 },
        "gemini-helium": { input_cost_per_token: 1.5e-6, output_cost_per_token: 7.5e-6 },
        "qwen-max": { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(9).fill("modelPriced"),
      );
      for (const [index, expected] of [
        7.5e-6, 8.25e-6, 6e-6, 75e-6, 40e-6, 45e-6, 50e-6, 15e-6, 10e-6,
      ].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists and reloads the Antigravity usage cache and serves fromMemory reads without disk I/O",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "empty-session.db"), (db) => createTables(db));

        // Equal-quality cross-file dedupe across nested dir `a/nested.db` vs sibling `a-db.db`:
        // disk walk visits `a/nested.db` before `a-db.db`, and cache reload must assign the same owner.
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        const sharedUsageNested = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        const sharedUsageSibling = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageNested), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageSibling), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(records(first).length, 3);
        const diskShared = records(first).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(diskShared?.sessionId, "nested");
        assert.strictEqual(diskShared?.model, "claude-opus-4-6");

        const encodedPayload = JSON.parse(encodeAntigravityUsageCache(firstCache)) as {
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        const reloadedCache = makeAntigravityUsageCache();
        const decoded = decodeAntigravityUsageCache(encodedPayload);
        for (const [canonical, entry] of decoded) reloadedCache.databases.set(canonical, entry);

        const fromMemoryFull = yield* readAntigravityUsageFromCache([dir], 0, reloadedCache);
        const cachedShared = records(fromMemoryFull).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(cachedShared?.sessionId, diskShared?.sessionId);
        assert.strictEqual(cachedShared?.model, diskShared?.model);
        assert.deepStrictEqual(
          records(fromMemoryFull).map((record) => [
            record.dedupeKey,
            record.totals.uncachedInputTokens,
          ]),
          [
            ["antigravity:11:r-shared", 30],
            ["antigravity:11:r-2", 80],
            ["antigravity:11:r-1", 50],
          ],
        );

        // Negative token counts in persisted cache entries are rejected rather than reused.
        const corruptedKey = path.join(dir, "cached-session.db");
        const corruptedRow = [...(encodedPayload.databases[corruptedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        const corruptedDecoded = decodeAntigravityUsageCache({
          ...encodedPayload,
          databases: {
            ...encodedPayload.databases,
            [corruptedKey]: { ...encodedPayload.databases[corruptedKey], c: [corruptedRow] },
          },
        });
        assert.isFalse(corruptedDecoded.has(corruptedKey));

        const fromMemoryWindowed = yield* readAntigravityUsageFromCache(
          [dir],
          1780400000000,
          reloadedCache,
        );
        assert.deepStrictEqual(
          records(fromMemoryWindowed).map((record) => record.dedupeKey),
          ["antigravity:11:r-2"],
        );

        // Unchanged disk scan against reloaded cache keeps dirty false and reuses cached resolution.
        const second = yield* readAntigravityUsage(dir, 0, reloadedCache);
        assert.isFalse(reloadedCache.dirty);
        assert.deepStrictEqual(records(second), records(first));

        // Creating or removing an empty configured root updates cache.resolved.existingDirs on hit.
        const emptyRoot = path.join(dir, "extra-root");
        const missingExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...missingExtra.existingDirs], [dir]);
        yield* fs.makeDirectory(emptyRoot);
        const withExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...withExtra.existingDirs], [dir, emptyRoot]);
        assert.deepStrictEqual([...(reloadedCache.resolved?.existingDirs ?? [])], [dir, emptyRoot]);
        const cachedWithExtra = yield* readAntigravityUsageFromCache(
          [dir, emptyRoot],
          0,
          reloadedCache,
        );
        assert.deepStrictEqual([...cachedWithExtra.existingDirs], [dir, emptyRoot]);

        // Corrupting a previously cached database evicts its stale entry from cache.databases.
        yield* fs.writeFileString(path.join(dir, "cached-session.db"), "corrupted");
        const afterCorrupt = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.include(afterCorrupt.errors, path.join(dir, "cached-session.db"));
        assert.isFalse(reloadedCache.databases.has(path.join(dir, "cached-session.db")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an empty WAL left by the reader's own read-only open keeps the cache valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "wal-session.db");
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode=WAL");
          yield* createTables(db);
        }),
      );
      assert.isFalse(yield* fs.exists(`${file}-wal`));

      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual((yield* fs.stat(`${file}-wal`)).size, 0n);

      cache.dirty = false;
      yield* readAntigravityUsage(dir, 0, cache);
      assert.isFalse(cache.dirty);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "compacts duplicate within-database candidates, upgrades legacy v2 caches, and preserves cross-database model learning",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp = protoNumber(1, 1780000000);
        const usageA = [
          ...protoNumber(1, 1532),
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoText(11, "resp-dup"),
        ];
        const usageB = [
          ...protoNumber(1, 1532),
          ...protoNumber(2, 120),
          ...protoNumber(3, 40),
          ...protoText(11, "resp-dup"),
          ...protoText(12, "resp-dup-alt"),
        ];
        // Two candidates sharing a key with distinct non-concrete modelIds stay separate until
        // another database teaches the concrete name for modelId 9999.
        const unknownA = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 50),
          ...protoText(11, "resp-cross"),
        ];
        const unknownB = [
          ...protoNumber(1, 9999),
          ...protoNumber(2, 50),
          ...protoText(11, "resp-cross"),
        ];
        const sessionPath = path.join(dir, "session.db");
        yield* seedDatabase(sessionPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usageA),
                  ...protoText(19, "Gemini 4 Neon"),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usageB), ...protoBytes(8, stamp)]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([...protoBytes(9, unknownA), ...protoBytes(8, stamp)]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              2,
              new Uint8Array([...protoBytes(9, unknownB), ...protoBytes(8, stamp)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "teacher.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 9999),
                  ...protoText(19, "Gemini 4 Carbon"),
                  ...protoBytes(4, [...protoNumber(2, 10), ...protoText(11, "resp-teacher")]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
          }),
        );

        const cache = makeAntigravityUsageCache();
        const result = yield* readAntigravityUsage([dir], 0, cache);
        assert.deepStrictEqual(result.errors, []);

        // Same-DB step+generation duplicates for resp-dup collapse to 1 candidate; incompatible
        // non-concrete modelIds for resp-cross stay separate so global learned model 9999 wins.
        const cachedSession = cache.databases.get(sessionPath)?.data;
        assert.isDefined(cachedSession);
        assert.strictEqual(cachedSession?.candidates.length, 3);
        const resolved = records(result);
        const dupRecord = resolved.find((record) => record.dedupeKey === "antigravity:11:resp-dup");
        assert.strictEqual(dupRecord?.model, "gemini-4-neon");
        assert.strictEqual(dupRecord?.totals.uncachedInputTokens, 120);
        const crossRecord = resolved.find(
          (record) => record.dedupeKey === "antigravity:11:resp-cross",
        );
        assert.strictEqual(crossRecord?.model, "gemini-4-carbon");

        // Chunked encoding matches monolithic encoding and omits redundant dedupeKey strings.
        const encoded = encodeAntigravityUsageCache(cache);
        assert.strictEqual(Array.from(encodeAntigravityUsageCacheChunks(cache)).join(""), encoded);
        const parsed = JSON.parse(encoded) as {
          readonly version: number;
          readonly strings: string[];
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        assert.strictEqual(parsed.version, 4);
        assert.isFalse(isLegacyAntigravityUsageCache(parsed));
        assert.strictEqual(parsed.databases[sessionPath]?.c?.[0]?.[8], 0);

        // Legacy v2 cache entries with uncompacted duplicates decode and compact automatically.
        const legacyDoc = {
          version: 2,
          strings: ["gemini-4-neon", "session"],
          databases: {
            [sessionPath]: {
              f: cache.databases.get(sessionPath)!.fingerprint,
              m: [[1532, 0]],
              c: [
                [
                  1780000000000,
                  0,
                  1,
                  100,
                  0,
                  0,
                  40,
                  0,
                  "antigravity:11:resp-dup",
                  1532,
                  4,
                  2,
                  ["antigravity:11:resp-dup"],
                ],
                [
                  1780000000000,
                  0,
                  1,
                  120,
                  0,
                  0,
                  40,
                  0,
                  "antigravity:11:resp-dup",
                  1532,
                  4,
                  2,
                  ["antigravity:11:resp-dup", "antigravity:12:resp-dup-alt"],
                ],
              ],
            },
          },
        };
        assert.isTrue(isLegacyAntigravityUsageCache(legacyDoc));
        const upgraded = decodeAntigravityUsageCache(legacyDoc);
        const upgradedCandidates = upgraded.get(sessionPath)?.data?.candidates ?? [];
        assert.strictEqual(upgradedCandidates.length, 1);
        assert.strictEqual(upgradedCandidates[0]?.record.totals.uncachedInputTokens, 120);
        assert.deepStrictEqual(upgradedCandidates[0]?.keys, [
          "antigravity:11:resp-dup",
          "antigravity:12:resp-dup-alt",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's cached usage in later reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const file = path.join(dir, "deleted-session.db");
      const stamp = protoNumber(1, 1780000000);
      const usage = [...protoNumber(2, 100), ...protoNumber(3, 40), ...protoText(11, "response-1")];
      const generation = protoBytes(1, [
        ...protoBytes(4, usage),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, stamp)),
      ]);
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(generation)]);
        }),
      );

      const cache = makeAntigravityUsageCache();
      const before = records(yield* readAntigravityUsage(dir, 0, cache));
      assert.strictEqual(before.length, 1);

      yield* fs.remove(file);
      const after = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(after.errors, []);
      assert.deepStrictEqual(records(after), before);
      const reloaded = makeAntigravityUsageCache();
      for (const [canonical, entry] of decodeAntigravityUsageCache(
        JSON.parse(encodeAntigravityUsageCache(cache)),
      )) {
        reloaded.databases.set(canonical, entry);
      }
      assert.deepStrictEqual(
        records(yield* readAntigravityUsageFromCache([dir], 0, reloaded)),
        before,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's usage from an unfolded version 3 cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const file = path.join(dir, "deleted-session.db");
      const sharedKeys = ["antigravity:11:a", "antigravity:12:a", "antigravity:7:a"];
      const splitKeys = ["antigravity:11:b"];
      const load = (document: unknown) => {
        const cache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
          cache.databases.set(canonical, entry);
        }
        return cache;
      };
      const cache = load({
        version: 3,
        strings: ["gemini-3-pro", "deleted-session", ""],
        databases: {
          [file]: {
            f: "deleted",
            m: [[9002, 0]],
            c: [
              [5000, 0, 1, 100, 0, 0, 40, 0, sharedKeys[0], 0, 4, 2, sharedKeys],
              [1000, 2, 1, 120, 0, 0, 30, 0, sharedKeys[0], 0, 0, 2, sharedKeys],
              // Only the second model id is known, so folding these rows would lose the model.
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9001, 0, 2, splitKeys],
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9002, 0, 2, splitKeys],
            ],
          },
        },
      });
      assert.strictEqual(cache.databases.get(file)?.data?.candidates.length, 3);

      const read = records(yield* readAntigravityUsageFromCache([dir], 0, cache));
      assert.deepStrictEqual(
        read.map(({ dedupeKey, model, timestampMs, totals }) => [
          dedupeKey,
          model,
          timestampMs,
          totals.uncachedInputTokens,
          totals.outputTokens,
        ]),
        [
          ["antigravity:11:a", "gemini-3-pro", 1000, 120, 40],
          ["antigravity:11:b", "gemini-3-pro", 3000, 50, 0],
        ],
      );

      const encoded = JSON.parse(encodeAntigravityUsageCache(cache));
      assert.strictEqual(encoded.version, 4);
      assert.deepStrictEqual(encoded.databases[file].c[0].at(-1), [7, "a"]);
      const reloaded = load(encoded);
      assert.deepStrictEqual(reloaded.databases, cache.databases);

      // A folded row reports its earlier time, but its later raw time still keeps the deleted
      // database, whose model names price the live one.
      yield* seedDatabase(path.join(dir, "live-session.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(9, [
                ...protoNumber(1, 9002),
                ...protoNumber(2, 10),
                ...protoText(11, "live"),
              ]),
            ),
          ]);
        }),
      );
      const liveModel = (cutoffMs: number) =>
        readAntigravityUsage(dir, 0, reloaded, cutoffMs).pipe(
          Effect.map(
            (result) =>
              records(result).find(({ dedupeKey }) => dedupeKey === "antigravity:11:live")?.model,
          ),
        );
      assert.strictEqual(yield* liveModel(4000), "gemini-3-pro");
      assert.strictEqual(yield* liveModel(6000), "antigravity-model-9002");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
