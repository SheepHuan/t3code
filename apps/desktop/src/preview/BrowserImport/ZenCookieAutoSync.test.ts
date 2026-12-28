import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  type ManagedPolicyDocument,
  type ZenCookieAutoSyncMapping,
} from "@t3tools/contracts";
import type { Cookie, CookiesSetDetails, Session } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fs.watch observes WAL writes directly; Effect FileSystem has no watch API.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import { vi } from "vite-plus/test";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";
import * as ZenCookieAutoSync from "./ZenCookieAutoSync.ts";

const mapping: ZenCookieAutoSyncMapping = {
  sourceId: "zen",
  sourceProfileDirectory: "Profiles/zen.default",
  sourceContainerId: 0,
  targetProfileId: "default",
};

const allow = (): ManagedPolicyDocument => ({ schemaVersion: 1, organization: "T3" });
const deny = (): ManagedPolicyDocument => ({
  schemaVersion: 1,
  organization: "Acme",
  limits: { browserCookieImport: false },
});

const writeDatabase = (
  file: string,
  cookies: ReadonlyArray<{
    host?: string;
    name: string;
    value: string;
    path?: string;
    originAttributes?: string;
    expiry?: number;
  }>,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("pragma user_version = 15");
    database.exec(`create table moz_cookies (
      host text, name text, value text, path text, expiry integer,
      isSecure integer, isHttpOnly integer, sameSite integer,
      originAttributes text not null default ''
    )`);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run(
        cookie.host ?? "example.test",
        cookie.name,
        cookie.value,
        cookie.path ?? "/",
        cookie.expiry ?? 1_800_000_000,
        1,
        0,
        1,
        cookie.originAttributes ?? "",
      );
    }
    database.close();
  });

const insertCookies = (
  file: string,
  cookies: ReadonlyArray<{ readonly host?: string; readonly name: string; readonly value: string }>,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run(
        cookie.host ?? "example.test",
        cookie.name,
        cookie.value,
        "/",
        1_800_000_000,
        1,
        0,
        1,
        "",
      );
    }
    database.close();
  });

const cookieSession = (options?: {
  readonly rejectCookieName?: string;
  readonly nowMs?: () => number;
}) => {
  const written: Array<CookiesSetDetails> = [];
  const stored = new Map<string, Cookie>();
  let flushes = 0;
  const flushWaiters: Array<() => void> = [];
  const storeKey = (domain: string, hostOnly: boolean, path: string, name: string) =>
    `${domain.toLowerCase()}\u0000${hostOnly ? "1" : "0"}\u0000${path}\u0000${name}`;
  const session = {
    cookies: {
      get: () => Promise.resolve([...stored.values()]),
      set: (details: CookiesSetDetails) => {
        if (options?.rejectCookieName !== undefined && details.name === options.rejectCookieName) {
          return Promise.reject(new Error(`Rejected cookie ${details.name}`));
        }
        written.push(details);
        const hostOnly = details.domain === undefined;
        const domain = details.domain ?? new URL(details.url).hostname;
        const path = details.path ?? "/";
        const name = details.name ?? "";
        const key = storeKey(domain, hostOnly, path, name);
        const expired =
          details.expirationDate !== undefined &&
          (options?.nowMs !== undefined
            ? details.expirationDate * 1000 <= options.nowMs()
            : details.expirationDate <= 1);
        if (expired) {
          stored.delete(key);
        } else {
          stored.set(key, {
            domain,
            hostOnly,
            path,
            name,
            value: details.value ?? "",
            secure: Boolean(details.secure),
            httpOnly: Boolean(details.httpOnly),
            sameSite: details.sameSite ?? "lax",
            session: details.expirationDate === undefined,
            ...(details.expirationDate === undefined
              ? {}
              : { expirationDate: details.expirationDate }),
          });
        }
        return Promise.resolve();
      },
      flushStore: () => {
        flushes += 1;
        for (const resolve of flushWaiters.splice(0)) resolve();
        return Promise.resolve();
      },
    },
  } as unknown as Session;
  return {
    session,
    written,
    stored,
    deleteCookie: (name: string) => {
      for (const [key, cookie] of stored) {
        if (cookie.name === name) stored.delete(key);
      }
    },
    overwriteCookie: (name: string, value: string) => {
      for (const [key, cookie] of stored) {
        if (cookie.name === name) stored.set(key, { ...cookie, value });
      }
    },
    clearCookies: () => {
      stored.clear();
    },
    flushes: () => flushes,
    /** Resolves the next time a completed import is flushed; no polling or sleep. */
    nextFlush: () => new Promise<void>((resolve) => flushWaiters.push(resolve)),
  };
};

const withService = <A, E>(
  input: {
    readonly home: string;
    readonly session: Session;
    readonly getSession?: ZenCookieAutoSync.ZenCookieAutoSyncOptions["getSession"];
    readonly getPartition?: ZenCookieAutoSync.ZenCookieAutoSyncOptions["getPartition"];
    readonly policy: ManagedPolicyDocument;
    readonly policyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
    readonly debounceMs?: number;
    readonly nowMs?: () => number;
    readonly onBackgroundSyncComplete?: () => void;
    readonly onCopyFile?: (fromPath: string) => void;
    readonly onReadFileString?: (filePath: string) => void;
    readonly onGetSession?: () => void;
  },
  use: (service: ZenCookieAutoSync.ZenCookieAutoSync["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* ZenCookieAutoSync.ZenCookieAutoSync;
    return yield* use(service);
  }).pipe(
    Effect.provide(
      ZenCookieAutoSync.layerWithOptions({
        ...(input.debounceMs === undefined ? {} : { debounceMs: input.debounceMs }),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        ...(input.getPartition === undefined ? {} : { getPartition: input.getPartition }),
        ...(input.onBackgroundSyncComplete === undefined
          ? {}
          : { onBackgroundSyncComplete: input.onBackgroundSyncComplete }),
        getSession: (scope, persistent, namespace) => {
          input.onGetSession?.();
          return input.getSession
            ? input.getSession(scope, persistent, namespace)
            : Effect.succeed(input.session);
        },
      }).pipe(
        Layer.provide(input.policyLayer ?? DesktopManagedPolicy.layerTest(input.policy)),
        Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: input.home })),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(
          input.onCopyFile === undefined && input.onReadFileString === undefined
            ? NodeServices.layer
            : Layer.effect(
                FileSystem.FileSystem,
                Effect.map(FileSystem.FileSystem, (fileSystem) => ({
                  ...fileSystem,
                  copyFile: (fromPath, toPath) =>
                    Effect.sync(() => input.onCopyFile?.(fromPath)).pipe(
                      Effect.andThen(fileSystem.copyFile(fromPath, toPath)),
                    ),
                  readFileString: (path, encoding) =>
                    Effect.sync(() => input.onReadFileString?.(path)).pipe(
                      Effect.andThen(fileSystem.readFileString(path, encoding)),
                    ),
                })),
              ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    ),
    Effect.scoped,
  );

const zenFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const profile = `${root}/Profiles/zen.default`;
  yield* fileSystem.makeDirectory(profile, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
  );
  yield* writeDatabase(`${profile}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  return { home, profile, database: `${profile}/cookies.sqlite` };
});

const zenContainerFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const profile = `${root}/Profiles/zen.default`;
  yield* fileSystem.makeDirectory(profile, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
  );
  yield* writeDatabase(`${profile}/cookies.sqlite`, [
    { name: "default-one", value: "v1" },
    { name: "default-two", value: "v2" },
    { name: "container", value: "v3", originAttributes: "^userContextId=2" },
  ]);
  return { home };
});

const zenTwoProfileFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const personal = `${root}/Profiles/zen.default`;
  const work = `${root}/Profiles/zen.work`;
  yield* fileSystem.makeDirectory(personal, { recursive: true });
  yield* fileSystem.makeDirectory(work, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    [
      "[Profile0]",
      "Name=Personal",
      "IsRelative=1",
      "Path=Profiles/zen.default",
      "[Profile1]",
      "Name=Work",
      "IsRelative=1",
      "Path=Profiles/zen.work",
      "",
    ].join("\n"),
  );
  yield* writeDatabase(`${personal}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  yield* writeDatabase(`${work}/cookies.sqlite`, [{ name: "three", value: "v3" }]);
  return { home };
});

describe("ZenCookieAutoSync", () => {
  it.effect("watches and reads nothing while disabled", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            assert.isFalse((yield* service.getStatus).enabled);
            const result = yield* service.syncNow();
            assert.equal(result.imported, 0);
            yield* service.syncBeforeNavigate();
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports incrementally and skips unchanged files before navigation", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            assert.isTrue((yield* service.getStatus).enabled);
            assert.equal((yield* service.getStatus).totalSynced, 2);
            // Enabling copies the cookies already in the database.
            assert.lengthOf(fake.written, 2);
            assert.equal(fake.flushes(), 1);

            const first = yield* service.syncNow();
            assert.deepEqual(
              { imported: first.imported, totalSynced: first.totalSynced, skipped: first.skipped },
              {
                imported: 0,
                totalSynced: 2,
                skipped: 0,
              },
            );
            assert.lengthOf(fake.written, 2);

            const second = yield* service.syncNow();
            assert.equal(second.imported, 0);
            assert.equal(second.totalSynced, 2);
            assert.lengthOf(fake.written, 2);

            const syncedAt = (yield* service.getStatus).lastSyncedAt;
            yield* service.syncBeforeNavigate("env1");
            assert.equal((yield* service.getStatus).lastSyncedAt, syncedAt);

            yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
            yield* service.syncBeforeNavigate("env1");
            assert.equal((yield* service.getStatus).totalSynced, 3);
            assert.lengthOf(fake.written, 3);
            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "one",
              "three",
              "two",
            ]);

            yield* insertCookies(fixture.database, [{ name: "four", value: "v4" }]);
            const incremental = yield* service.syncNow();
            assert.deepEqual(
              {
                imported: incremental.imported,
                totalSynced: incremental.totalSynced,
                skipped: incremental.skipped,
              },
              { imported: 1, totalSynced: 4, skipped: 0 },
            );
            assert.equal((yield* service.getStatus).totalSynced, 4);

            yield* service.configure({ environmentId: "env1", enabled: false, mappings: [] });
            assert.isFalse((yield* service.getStatus).enabled);
            assert.equal((yield* service.getStatus).totalSynced, 0);
            const disabled = yield* service.syncNow();
            assert.equal(disabled.imported, 0);
            assert.equal(disabled.totalSynced, 0);
            assert.lengthOf(fake.written, 4);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a mapping whose profile directory is not in the source listing", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [{ ...mapping, sourceProfileDirectory: "../../../etc" }],
            });
            // The saved path is rejected before any watcher, database read, or cookie write.
            assert.equal((yield* service.syncNow()).imported, 0);
            yield* service.syncBeforeNavigate("env1");
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops syncing when the policy changes to forbid cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      const policyRef = yield* Ref.make(allow());
      const policyLayer = Layer.succeed(
        DesktopManagedPolicy.DesktopManagedPolicy,
        DesktopManagedPolicy.DesktopManagedPolicy.of({
          read: Ref.get(policyRef).pipe(
            Effect.map((document) => ({ source: "/test/policy.json", document })),
          ),
        }),
      );
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow(), policyLayer },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping],
            });
            // The initial import ran once, so Sync now has nothing new to write.
            assert.equal((yield* service.syncNow()).imported, 0);
            assert.lengthOf(fake.written, 2);

            yield* Ref.set(policyRef, deny());
            const blocked = yield* service.syncNow();
            assert.equal(blocked.imported, 0);
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the total imported count across every mapping", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [
                mapping,
                { ...mapping },
                { ...mapping, sourceProfileDirectory: "Profiles/zen.work" },
              ],
            });
            // Duplicate mappings are deduplicated and a later mapping must not replace the aggregate.
            const initialStatus = yield* service.getStatus;
            assert.equal(initialStatus.lastImported, 3);
            assert.equal(initialStatus.totalSynced, 3);
            const noChange = yield* service.syncNow();
            assert.equal(noChange.imported, 0);
            assert.equal(noChange.totalSynced, 3);

            // Removing one mapping keeps the surviving mapping's tracked cookies without re-importing.
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping],
            });
            assert.equal((yield* service.getStatus).totalSynced, 2);
            const afterRemoval = yield* service.syncNow();
            assert.equal(afterRemoval.imported, 0);
            assert.equal(afterRemoval.totalSynced, 2);
          }),
      );
      assert.lengthOf(fake.written, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("updates totalSynced during initialSync when another mapping fails", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        `${fixture.home}/Library/Application Support/zen/Profiles/zen.work/cookies.sqlite`,
        "corrupt-sqlite-database",
      );
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping, { ...mapping, sourceProfileDirectory: "Profiles/zen.work" }],
            });
            const status = yield* service.getStatus;
            assert.isTrue(status.enabled);
            assert.equal(status.totalSynced, 2);
            assert.isNotNull(status.lastError);
          }),
      );
      assert.lengthOf(fake.written, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to start when the managed policy forbids browser cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService({ home: fixture.home, session: fake.session, policy: deny() }, (service) =>
        Effect.gen(function* () {
          yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
          assert.isFalse((yield* service.getStatus).enabled);
          assert.equal((yield* service.syncNow()).imported, 0);
        }),
      );
      assert.lengthOf(fake.written, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports the cookies already present as soon as syncing is enabled", () =>
    Effect.gen(function* () {
      const fixture = yield* zenContainerFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            const status = yield* service.getStatus;
            assert.isTrue(status.enabled);
            assert.equal(status.lastImported, 2);
            assert.isNotNull(status.lastSyncedAt);
            // The default-container mapping must not copy the container's cookie.
            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "default-one",
              "default-two",
            ]);
            assert.equal(fake.flushes(), 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps its watchers and writes when the same configuration repeats", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            const input = {
              environmentId: "env1",
              enabled: true,
              mappings: [mapping] as ReadonlyArray<ZenCookieAutoSyncMapping>,
            };
            yield* service.configure(input);
            const syncedAt = (yield* service.getStatus).lastSyncedAt;
            assert.lengthOf(fake.written, 2);

            yield* service.configure(input);
            assert.equal((yield* service.getStatus).lastSyncedAt, syncedAt);
            assert.lengthOf(fake.written, 2);
            assert.equal(fake.flushes(), 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("observes cookies appended in place to an existing WAL file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-wal-" });
      const root = `${home}/Library/Application Support/zen`;
      const profile = `${root}/Profiles/zen.default`;
      yield* fileSystem.makeDirectory(profile, { recursive: true });
      yield* fileSystem.writeFileString(
        `${root}/profiles.ini`,
        "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
      );
      const database = `${profile}/cookies.sqlite`;
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const connection = new NodeSqlite.DatabaseSync(database);
          connection.exec("pragma user_version = 15");
          connection.exec("pragma journal_mode = WAL");
          // Keep every commit in the WAL so the fixture stays a live, uncheckpointed file.
          connection.exec("pragma wal_autocheckpoint = 0");
          connection.exec(`create table moz_cookies (
            host text, name text, value text, path text, expiry integer,
            isSecure integer, isHttpOnly integer, sameSite integer,
            originAttributes text not null default ''
          )`);
          const insert = connection.prepare(
            "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          insert.run("example.test", "one", "v1", "/", 1_800_000_000, 1, 0, 1, "");
          insert.run("example.test", "two", "v2", "/", 1_800_000_000, 1, 0, 1, "");
          return connection;
        }),
        (connection) => Effect.sync(() => connection.close()),
      );

      const fake = cookieSession();
      yield* withService(
        { home, session: fake.session, policy: allow(), debounceMs: 20 },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            assert.lengthOf(fake.written, 2);

            const nextFlush = fake.nextFlush();
            // Appending through the open writer changes the existing WAL in place: no rotation,
            // no rename, and no directory-level event on macOS.
            yield* Effect.sync(() => {
              writer
                .prepare(
                  "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .run("example.test", "three", "v3", "/", 1_800_000_000, 1, 0, 1, "");
            });
            yield* Effect.promise(() => nextFlush);

            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "one",
              "three",
              "two",
            ]);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent configure calls with identical mappings into one initial sync",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        yield* withService(
          { home: fixture.home, session: fake.session, policy: allow(), debounceMs: 20 },
          (service) =>
            Effect.gen(function* () {
              const input = { environmentId: "env1", enabled: true, mappings: [mapping] };
              yield* Effect.all([service.configure(input), service.configure(input)], {
                concurrency: "unbounded",
              });
              assert.lengthOf(fake.written, 2);
              assert.equal(fake.flushes(), 1);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "avoids copying SQLite during profile lookup and settles unchanged permanently skipped cookies",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession({ rejectCookieName: "two" });
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);
              assert.lengthOf(fake.written, 1);

              // First unchanged navigation retries the skipped cookie once.
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 2);

              // Subsequent unchanged navigations settle instead of re-copying SQLite on every call.
              yield* service.syncBeforeNavigate("env1");
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 2);

              // A real database change wakes syncBeforeNavigate again.
              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 3);
              assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), ["one", "three"]);

              // Explicit syncNow still forces a read.
              const forced = yield* service.syncNow();
              assert.equal(forced.skipped, 1);
              assert.lengthOf(copiedDatabases, 4);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses the resolved database path and skips getSession when target container cookies are unchanged",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        let profilesIniReads = 0;
        let sessionCalls = 0;
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onReadFileString: (filePath) => {
              if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
            onGetSession: () => {
              sessionCalls += 1;
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 1);
              assert.lengthOf(copiedDatabases, 1);

              yield* service.syncBeforeNavigate("env1");
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 1);
              assert.lengthOf(copiedDatabases, 1);

              // Modify the database in another container so the file fingerprint changes while
              // the watched default container (0) keeps the exact same cookies.
              yield* Effect.sync(() => {
                const database = new NodeSqlite.DatabaseSync(fixture.database);
                database
                  .prepare(
                    "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                  )
                  .run(
                    "example.test",
                    "other-container",
                    "v3",
                    "/",
                    1_800_000_000,
                    1,
                    0,
                    1,
                    "^userContextId=2",
                  );
                database.close();
              });

              yield* service.syncBeforeNavigate("env1");
              assert.equal(sessionCalls, 1);
              // Explicit Sync now inspects the live target session so deleted or overwritten
              // cookies can be repaired even when Zen's database did not change.
              const forced = yield* service.syncNow();
              assert.equal(forced.imported, 0);
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 2);
              assert.lengthOf(copiedDatabases, 3);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lists source profiles once per configure for mappings that share a source", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fake = cookieSession();
      let profilesIniReads = 0;
      yield* withService(
        {
          home: fixture.home,
          session: fake.session,
          policy: allow(),
          onReadFileString: (filePath) => {
            if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
          },
        },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping, { ...mapping, sourceProfileDirectory: "Profiles/zen.work" }],
            });
            assert.equal(profilesIniReads, 1);
            yield* service.syncBeforeNavigate("env1");
            assert.equal(profilesIniReads, 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips background watcher copies after a long idle period and resumes after navigation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        let now = 0;
        const copiedDatabases: Array<string> = [];
        const pendingBackgroundSyncs: Array<() => void> = [];
        const nextBackgroundSync = () => {
          const done = new Promise<void>((resolve) => {
            pendingBackgroundSyncs.push(resolve);
          });
          return Effect.promise(() => done);
        };
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            debounceMs: 20,
            nowMs: () => now,
            onBackgroundSyncComplete: () => {
              pendingBackgroundSyncs.shift()?.();
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);

              // With recent activity, the watcher folds a real write into a sync.
              const firstWatch = nextBackgroundSync();
              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* firstWatch;
              assert.lengthOf(copiedDatabases, 2);
              assert.lengthOf(fake.written, 3);

              // After the idle window, background writes no longer copy SQLite.
              now = 6 * 60_000;
              const idleWatch = nextBackgroundSync();
              yield* insertCookies(fixture.database, [{ name: "four", value: "v4" }]);
              yield* idleWatch;
              assert.lengthOf(copiedDatabases, 2);
              assert.lengthOf(fake.written, 3);

              // A navigation marks the mapping active again and syncs immediately.
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 3);
              assert.lengthOf(fake.written, 4);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "invalidates the cached database path when the database disappears and the profile leaves profiles.ini",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenTwoProfileFixture();
        const fileSystem = yield* FileSystem.FileSystem;
        const fake = cookieSession();
        let profilesIniReads = 0;
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onReadFileString: (filePath) => {
              if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.equal(profilesIniReads, 1);
              assert.lengthOf(copiedDatabases, 1);

              const root = `${fixture.home}/Library/Application Support/zen`;
              const removedDatabase = `${root}/Profiles/zen.default/cookies.sqlite`;
              yield* fileSystem.remove(removedDatabase);
              yield* fileSystem.writeFileString(`${removedDatabase}-wal`, "orphan-wal");
              yield* fileSystem.writeFileString(
                `${root}/profiles.ini`,
                "[Profile1]\nName=Work\nIsRelative=1\nPath=Profiles/zen.work\n",
              );

              yield* service.syncBeforeNavigate("env1");
              assert.equal(profilesIniReads, 2);
              assert.lengthOf(copiedDatabases, 1);
              assert.isNull((yield* service.getStatus).lastError);

              // Recreating the file outside the allowlist must not bypass profile validation.
              yield* writeDatabase(removedDatabase, [{ name: "rogue", value: "v9" }]);
              const forced = yield* service.syncNow();
              assert.equal(forced.imported, 0);
              assert.equal(profilesIniReads, 3);
              assert.lengthOf(copiedDatabases, 1);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "restores cookies deleted or overwritten in the target session on syncNow without rewriting unchanged or expired ones",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-reconcile-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const now = 1_750_000_000_000;
        yield* writeDatabase(`${profile}/cookies.sqlite`, [
          { name: "one", value: "v1" },
          { name: "two", value: "v2" },
          { name: "three", value: "v3" },
          { name: "expired", value: "old", expiry: 1_000_000_000 },
        ]);

        const fake = cookieSession({ nowMs: () => now });
        yield* withService(
          { home, session: fake.session, policy: allow(), nowMs: () => now },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(fake.written, 4);

              // Simulate the site deleting one cookie and overwriting another inside Electron.
              fake.deleteCookie("one");
              fake.overwriteCookie("two", "stale");

              const repaired = yield* service.syncNow();
              assert.equal(repaired.imported, 2);
              assert.equal(repaired.skipped, 0);
              assert.deepEqual(
                fake.written.slice(4).map((cookie) => [cookie.name, cookie.value]),
                [
                  ["one", "v1"],
                  ["two", "v2"],
                ],
              );

              // A second Sync now finds the target session intact and skips the already-expired row.
              const clean = yield* service.syncNow();
              assert.equal(clean.imported, 0);
              assert.lengthOf(fake.written, 6);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "invalidates cached cookies only for cleared partitions or sessions so the next navigation re-imports them",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenTwoProfileFixture();
        const defaultSession = cookieSession();
        const workSession = cookieSession();
        const partitionForScope = (scope?: string) =>
          scope === "env1" ? "persist:default" : "persist:work";
        const workMapping: ZenCookieAutoSyncMapping = {
          ...mapping,
          sourceProfileDirectory: "Profiles/zen.work",
          targetProfileId: "work",
        };
        yield* withService(
          {
            home: fixture.home,
            session: defaultSession.session,
            getSession: (scope) =>
              Effect.succeed(scope === "env1" ? defaultSession.session : workSession.session),
            getPartition: (scope) => Effect.succeed(partitionForScope(scope)),
            policy: allow(),
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping, workMapping],
              });
              assert.lengthOf(defaultSession.written, 2);
              assert.lengthOf(workSession.written, 1);

              // Clearing the default partition drops only its cache.
              defaultSession.clearCookies();
              yield* service.invalidateCookies({ partitions: ["persist:default"] });
              assert.equal((yield* service.getStatus).totalSynced, 1);

              yield* service.syncBeforeNavigate();
              assert.lengthOf(defaultSession.written, 4);
              assert.lengthOf(workSession.written, 1);

              // Clearing the work session via CDP invalidates only the work mapping.
              workSession.clearCookies();
              yield* service.invalidateCookies({ session: workSession.session });
              assert.equal((yield* service.getStatus).totalSynced, 2);

              yield* service.syncBeforeNavigate();
              assert.lengthOf(defaultSession.written, 4);
              assert.lengthOf(workSession.written, 2);

              // Editing mappings preserves the surviving mapping's session reference so later
              // session-based invalidation still matches it.
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              defaultSession.clearCookies();
              yield* service.invalidateCookies({ session: defaultSession.session });
              assert.equal((yield* service.getStatus).totalSynced, 0);

              yield* service.syncBeforeNavigate();
              assert.lengthOf(defaultSession.written, 6);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("serializes syncBeforeNavigate behind an in-flight configure", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      const sessionEntered = yield* Deferred.make<void>();
      const releaseSession = yield* Deferred.make<void>();
      let gateSession = true;
      yield* withService(
        {
          home: fixture.home,
          session: fake.session,
          getSession: () =>
            Effect.gen(function* () {
              if (gateSession) {
                gateSession = false;
                yield* Deferred.succeed(sessionEntered, undefined);
                yield* Deferred.await(releaseSession);
              }
              return fake.session;
            }),
          policy: allow(),
        },
        (service) =>
          Effect.gen(function* () {
            const configuring = yield* service
              .configure({ environmentId: "env1", enabled: true, mappings: [mapping] })
              .pipe(Effect.forkChild);
            yield* Deferred.await(sessionEntered);

            // A navigation during startup configure waits for initialSync instead of returning early.
            const navigating = yield* service.syncBeforeNavigate("env1").pipe(Effect.forkChild);
            yield* Effect.yieldNow;
            assert.isUndefined(navigating.pollUnsafe());

            yield* Deferred.succeed(releaseSession, undefined);
            yield* Fiber.join(configuring);
            yield* Fiber.join(navigating);
            assert.lengthOf(fake.written, 2);
            assert.isFalse((yield* service.getStatus).syncing);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets status.syncing when syncBeforeNavigate hits its 2s timeout", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      const sessionBlocked = yield* Deferred.make<void>();
      let blockSession = false;
      yield* withService(
        {
          home: fixture.home,
          session: fake.session,
          getSession: () =>
            blockSession
              ? Deferred.succeed(sessionBlocked, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(fake.session),
          policy: allow(),
        },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
            blockSession = true;

            const navigating = yield* service.syncBeforeNavigate("env1").pipe(Effect.forkChild);
            yield* Deferred.await(sessionBlocked);
            assert.isTrue((yield* service.getStatus).syncing);

            yield* TestClock.adjust("2 seconds");
            yield* Fiber.join(navigating);
            assert.isFalse((yield* service.getStatus).syncing);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "coalesces repeated WAL writes into the armed window instead of resetting and starving the timer",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-coalesce-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const database = `${profile}/cookies.sqlite`;
        const writer = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const connection = new NodeSqlite.DatabaseSync(database);
            connection.exec("pragma user_version = 15");
            connection.exec("pragma journal_mode = WAL");
            connection.exec("pragma wal_autocheckpoint = 0");
            connection.exec(`create table moz_cookies (
              host text, name text, value text, path text, expiry integer,
              isSecure integer, isHttpOnly integer, sameSite integer,
              originAttributes text not null default ''
            )`);
            const insert = connection.prepare(
              "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            insert.run("example.test", "one", "v1", "/", 1_800_000_000, 1, 0, 1, "");
            return connection;
          }),
          (connection) => Effect.sync(() => connection.close()),
        );

        const debounceMs = 60_000;
        const armed = yield* Deferred.make<void>();
        const secondWalEvent = yield* Deferred.make<void>();
        let armedHandle: ReturnType<typeof setTimeout> | null = null;
        let armedCallback: (() => void) | null = null;
        let clearedArmedTimer = false;
        let watchSecondWrite = false;
        const realSetTimeout = globalThis.setTimeout;
        const realClearTimeout = globalThis.clearTimeout;
        using _setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
          callback: (...args: Array<unknown>) => void,
          delay?: number,
          ...args: Array<unknown>
        ) => {
          // oxlint-disable-next-line effecttsgo/global-timers -- Spy delegates to the real setTimeout used by ZenCookieAutoSync's watcher.
          const handle = realSetTimeout(callback, delay, ...args);
          if (delay === debounceMs && armedHandle === null) {
            armedHandle = handle;
            armedCallback = () => callback(...args);
            Deferred.doneUnsafe(armed, Effect.void);
          }
          return handle;
        }) as typeof setTimeout);
        using _clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
          handle?: ReturnType<typeof setTimeout>,
        ) => {
          if (handle !== undefined && handle === armedHandle) clearedArmedTimer = true;
          return realClearTimeout(handle);
        }) as typeof clearTimeout);

        const walPath = `${database}-wal`;
        const probeWatcher = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(walPath, { persistent: false }, () => {
              if (watchSecondWrite) Deferred.doneUnsafe(secondWalEvent, Effect.void);
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );
        void probeWatcher;

        const fake = cookieSession();
        yield* withService(
          { home, session: fake.session, policy: allow(), debounceMs },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(fake.written, 1);

              const nextFlush = fake.nextFlush();
              const insert = writer.prepare(
                "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
              );
              yield* Effect.sync(() => {
                insert.run("example.test", "two", "v2", "/", 1_800_000_000, 1, 0, 1, "");
              });
              yield* Deferred.await(armed);

              watchSecondWrite = true;
              yield* Effect.sync(() => {
                insert.run("example.test", "three", "v3", "/", 1_800_000_000, 1, 0, 1, "");
              });
              yield* Deferred.await(secondWalEvent);

              assert.isFalse(clearedArmedTimer);
              assert.isNotNull(armedCallback);
              yield* Effect.sync(() => {
                if (armedHandle !== null) realClearTimeout(armedHandle);
                armedCallback?.();
              });
              yield* Effect.promise(() => nextFlush);

              assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
                "one",
                "three",
                "two",
              ]);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (armedHandle !== null) realClearTimeout(armedHandle);
                }),
              ),
            ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "catches up background writes missed while idle as soon as noteActivity reports preview activity",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        let now = 0;
        const pendingBackgroundSyncs: Array<() => void> = [];
        const nextBackgroundSync = () => {
          const done = new Promise<void>((resolve) => {
            pendingBackgroundSyncs.push(resolve);
          });
          return Effect.promise(() => done);
        };
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            debounceMs: 20,
            nowMs: () => now,
            onBackgroundSyncComplete: () => {
              pendingBackgroundSyncs.shift()?.();
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(fake.written, 2);

              now = 6 * 60_000;
              const skippedIdleWatch = nextBackgroundSync();
              yield* insertCookies(fixture.database, [{ name: "fresh_session", value: "v9" }]);
              yield* skippedIdleWatch;
              assert.lengthOf(fake.written, 2);

              const resumedWatch = nextBackgroundSync();
              yield* service.noteActivity("env1");
              yield* resumedWatch;
              assert.deepEqual(
                fake.written.slice(2).map((cookie) => [cookie.name, cookie.value]),
                [["fresh_session", "v9"]],
              );
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reconciles diverged sibling cookies on hosts updated in Zen without clobbering independent logins on other hosts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sibling-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const database = `${profile}/cookies.sqlite`;
        const now = 1_750_000_000_000;
        yield* writeDatabase(database, [
          { host: "github.com", name: "user_session", value: "s1" },
          { host: "github.com", name: "_device_id", value: "dev1" },
          { host: ".github.com", name: "logged_in", value: "yes" },
          { host: ".github.com", name: "dotcom_user", value: "alice" },
          { host: "other.test", name: "session", value: "zen-old" },
        ]);

        const fake = cookieSession({ nowMs: () => now });
        yield* withService(
          { home, session: fake.session, policy: allow(), nowMs: () => now },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(fake.written, 5);

              // Electron loses GitHub's dotcom_user and logged_in while holding an independent login on other.test.
              fake.overwriteCookie("logged_in", "no");
              fake.deleteCookie("dotcom_user");
              fake.overwriteCookie("_device_id", "stale-electron-dev");
              fake.overwriteCookie("session", "electron-fresh");

              // Zen rotates only user_session on github.com; sibling .github.com/github.com rows stay unchanged in Zen.
              yield* Effect.sync(() => {
                const db = new NodeSqlite.DatabaseSync(database);
                db.prepare("update moz_cookies set value = ? where host = ? and name = ?").run(
                  "s2",
                  "github.com",
                  "user_session",
                );
                db.close();
              });

              yield* service.syncBeforeNavigate("env1");
              const syncedPairs = fake.written
                .slice(5)
                .map((cookie) => [cookie.name, cookie.value] as const)
                .toSorted((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
              assert.deepEqual(syncedPairs, [
                ["_device_id", "dev1"],
                ["dotcom_user", "alice"],
                ["logged_in", "yes"],
                ["user_session", "s2"],
              ]);
              const otherCookie = [...fake.stored.values()].find(
                (cookie) => cookie.domain === "other.test" && cookie.name === "session",
              );
              assert.equal(otherCookie?.value, "electron-fresh");
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "expires cookies deleted in Zen by exact key without clobbering sibling domains, paths, or independent logins",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-delete-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const database = `${profile}/cookies.sqlite`;
        const now = 1_750_000_000_000;
        yield* writeDatabase(database, [
          { host: ".github.com", name: "dotcom_user", value: "alice" },
          { host: "github.com", name: "user_session", value: "s1" },
          { host: ".github.com", name: "logged_in", value: "yes" },
          { host: "app.example.test", name: "sid", value: "host-sid", path: "/admin" },
          { host: "other.test", name: "token", value: "zen-token" },
          { host: "other.test", name: "session", value: "zen-session" },
        ]);

        const fake = cookieSession({ nowMs: () => now });
        yield* withService(
          { home, session: fake.session, policy: allow(), nowMs: () => now },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });

              // Independent Electron cookies sharing domain/path collisions and rotated other.test login.
              yield* Effect.promise(() =>
                fake.session.cookies.set({
                  url: "https://example.test/",
                  domain: ".example.test",
                  name: "sid",
                  value: "domain-sid",
                  path: "/",
                  secure: true,
                  httpOnly: true,
                  sameSite: "lax",
                  expirationDate: 1_800_000_000,
                }),
              );
              fake.overwriteCookie("token", "electron-token");
              fake.overwriteCookie("session", "electron-session");

              // Zen signs out of github.com, removes app.example.test/admin sid, and drops other.test token.
              yield* Effect.sync(() => {
                const db = new NodeSqlite.DatabaseSync(database);
                db.prepare(
                  "delete from moz_cookies where name in ('dotcom_user', 'user_session', 'sid', 'token')",
                ).run();
                db.prepare("update moz_cookies set value = 'no' where name = 'logged_in'").run();
                db.close();
              });

              yield* service.syncBeforeNavigate("env1");
              const livePairs = [...fake.stored.values()]
                .map((cookie) => [cookie.domain, cookie.path, cookie.name, cookie.value] as const)
                .toSorted((a, b) => a.join(":").localeCompare(b.join(":")));
              assert.deepEqual(livePairs, [
                [".example.test", "/", "sid", "domain-sid"],
                [".github.com", "/", "logged_in", "no"],
                ["other.test", "/", "session", "electron-session"],
                ["other.test", "/", "token", "electron-token"],
              ]);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ignores expired-row purges in Zen without calling getSession or clobbering independent logins",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-expired-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const database = `${profile}/cookies.sqlite`;
        let now = 1_750_000_000_000;
        yield* writeDatabase(database, [
          { host: "other.test", name: "short_lived", value: "ephemeral", expiry: 1_750_000_010 },
          { host: "other.test", name: "session", value: "zen-old", expiry: 1_800_000_000 },
        ]);

        let sessionCalls = 0;
        const fake = cookieSession({ nowMs: () => now });
        yield* withService(
          {
            home,
            session: fake.session,
            policy: allow(),
            nowMs: () => now,
            onGetSession: () => {
              sessionCalls += 1;
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.equal(sessionCalls, 1);

              // Electron independently rotates other.test's session, then short_lived expires and Zen purges it.
              fake.overwriteCookie("session", "electron-fresh");
              now = 1_750_000_020_000;
              yield* Effect.sync(() => {
                const db = new NodeSqlite.DatabaseSync(database);
                db.prepare("delete from moz_cookies where name = 'short_lived'").run();
                db.close();
              });

              yield* service.syncBeforeNavigate("env1");
              assert.equal(sessionCalls, 1);
              const sessionCookie = [...fake.stored.values()].find(
                (cookie) => cookie.domain === "other.test" && cookie.name === "session",
              );
              assert.equal(sessionCookie?.value, "electron-fresh");
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects incognito target mappings at configure time", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      let sessionCalls = 0;
      const fake = cookieSession();
      yield* withService(
        {
          home: fixture.home,
          session: fake.session,
          policy: allow(),
          onGetSession: () => {
            sessionCalls += 1;
          },
        },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [{ ...mapping, targetProfileId: INCOGNITO_BROWSER_PROFILE_ID }],
            });
            assert.equal(sessionCalls, 0);
            assert.lengthOf(fake.written, 0);
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "syncs one source database across multiple environments without duplicate SQLite copies or double-counted totals",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const localSession = cookieSession();
        const remoteSession = cookieSession();
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: localSession.session,
            getSession: (scope) =>
              Effect.succeed(scope === "env-remote" ? remoteSession.session : localSession.session),
            getPartition: (scope) => Effect.succeed(`persist:${scope ?? "shared"}`),
            policy: allow(),
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);
              assert.deepEqual(localSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "two",
              ]);
              assert.deepEqual(remoteSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "two",
              ]);
              const status = yield* service.getStatus;
              assert.equal(status.lastImported, 2);
              assert.equal(status.totalSynced, 2);

              // A single-environment configure (e.g. readCookies bootstrap) preserves already configured environments.
              yield* service.configure({
                environmentId: "env-local",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);

              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* service.syncBeforeNavigate();
              assert.lengthOf(copiedDatabases, 2);
              assert.deepEqual(localSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "three",
                "two",
              ]);
              assert.deepEqual(remoteSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "three",
                "two",
              ]);
              assert.equal((yield* service.getStatus).totalSynced, 3);

              // Invalidating only the remote partition re-syncs remote without rewriting local.
              remoteSession.clearCookies();
              yield* service.invalidateCookies({ partitions: ["persist:env-remote"] });
              yield* service.syncBeforeNavigate("env-remote", "env-remote");
              assert.lengthOf(localSession.written, 3);
              assert.lengthOf(remoteSession.written, 6);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "registers and syncs a newly opened remote environment on demand via syncBeforeNavigate",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenTwoProfileFixture();
        const sessions = new Map<string, ReturnType<typeof cookieSession>>();
        const getOrCreateSession = (scope: string) => {
          let existing = sessions.get(scope);
          if (existing === undefined) {
            existing = cookieSession();
            sessions.set(scope, existing);
          }
          return existing;
        };
        const copiedDatabases: Array<string> = [];
        const workMapping: ZenCookieAutoSyncMapping = {
          ...mapping,
          sourceProfileDirectory: "Profiles/zen.work",
          targetProfileId: "work",
        };
        yield* withService(
          {
            home: fixture.home,
            session: getOrCreateSession("env-local").session,
            getSession: (scope) => Effect.succeed(getOrCreateSession(scope ?? "shared").session),
            policy: allow(),
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local"],
                enabled: true,
                mappings: [mapping, workMapping],
              });
              assert.lengthOf(getOrCreateSession("env-local").written, 2);
              assert.lengthOf(getOrCreateSession(JSON.stringify(["env-local", "work"])).written, 1);
              assert.isUndefined(sessions.get("env-remote"));
              const copiesAfterConfigure = copiedDatabases.length;

              // Opening only the Default profile on a remote environment registers env-remote while
              // leaving its Work profile target uninitialized until authoritative configure runs.
              yield* service.syncBeforeNavigate("env-remote", "env-remote");
              assert.deepEqual(
                getOrCreateSession("env-remote")
                  .written.map((cookie) => cookie.name)
                  .sort(),
                ["one", "two"],
              );
              assert.lengthOf(getOrCreateSession("env-local").written, 2);
              const remoteWorkScope = JSON.stringify(["env-remote", "work"]);
              assert.isUndefined(sessions.get(remoteWorkScope));

              // Authoritative configure for A+B finishes initializing B's Work profile without
              // re-reading or re-writing A or B's already-initialized Default profile.
              const copiesBeforeBridge = copiedDatabases.length;
              assert.isAbove(copiesBeforeBridge, copiesAfterConfigure);
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping, workMapping],
              });
              assert.deepEqual(
                getOrCreateSession(remoteWorkScope).written.map((cookie) => cookie.name),
                ["three"],
              );
              assert.lengthOf(getOrCreateSession("env-local").written, 2);
              assert.lengthOf(getOrCreateSession("env-remote").written, 2);
              assert.equal(copiedDatabases.length, copiesBeforeBridge + 1);

              // Repeating the same authoritative configure once all targets are initialized is a no-op.
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping, workMapping],
              });
              assert.equal(copiedDatabases.length, copiesBeforeBridge + 1);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves pending debounce watcher updates for surviving environments when catalog membership changes",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const localSession = cookieSession();
        const remoteSession = cookieSession();
        const debounceMs = 60_000;
        const armed = yield* Deferred.make<void>();
        let armedHandle: ReturnType<typeof setTimeout> | null = null;
        let armedCallback: (() => void) | null = null;
        let clearedArmedTimer = false;
        const realSetTimeout = globalThis.setTimeout;
        const realClearTimeout = globalThis.clearTimeout;
        using _setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
          callback: (...args: Array<unknown>) => void,
          delay?: number,
          ...args: Array<unknown>
        ) => {
          // oxlint-disable-next-line effecttsgo/global-timers -- Spy observes the debounce timer armed by ZenCookieAutoSync.
          const handle = realSetTimeout(callback, delay, ...args);
          if (delay === debounceMs && armedHandle === null) {
            armedHandle = handle;
            armedCallback = () => callback(...args);
            Deferred.doneUnsafe(armed, Effect.void);
          }
          return handle;
        }) as typeof setTimeout);
        using _clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
          handle?: ReturnType<typeof setTimeout>,
        ) => {
          if (handle !== undefined && handle === armedHandle) clearedArmedTimer = true;
          return realClearTimeout(handle);
        }) as typeof clearTimeout);

        yield* withService(
          {
            home: fixture.home,
            session: localSession.session,
            getSession: (scope) =>
              Effect.succeed(scope === "env-remote" ? remoteSession.session : localSession.session),
            policy: allow(),
            debounceMs,
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local"],
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(localSession.written, 2);

              // A Zen edit arms the debounce timer before a remote environment joins the catalog.
              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* Deferred.await(armed);

              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping],
              });
              assert.isFalse(clearedArmedTimer);
              assert.deepEqual(remoteSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "three",
                "two",
              ]);

              // Firing the preserved debounce timer still delivers the pending update to env-local.
              const localFlush = localSession.nextFlush();
              yield* Effect.sync(() => {
                if (armedHandle !== null) realClearTimeout(armedHandle);
                armedCallback?.();
              });
              yield* Effect.promise(() => localFlush);
              assert.deepEqual(localSession.written.map((cookie) => cookie.name).sort(), [
                "one",
                "three",
                "two",
              ]);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (armedHandle !== null) realClearTimeout(armedHandle);
                }),
              ),
            ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resumes initial sync when a timed-out bootstrap configure is interrupted before completion",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        const sessionBlocked = yield* Deferred.make<void>();
        let blockSession = true;
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            getSession: () =>
              blockSession
                ? Deferred.succeed(sessionBlocked, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(fake.session),
            policy: allow(),
          },
          (service) =>
            Effect.gen(function* () {
              const timedOut = yield* service
                .configure({ environmentId: "env1", enabled: true, mappings: [mapping] })
                .pipe(Effect.timeoutOption("2 seconds"), Effect.forkChild);
              yield* Deferred.await(sessionBlocked);
              yield* TestClock.adjust("2 seconds");
              yield* Fiber.join(timedOut);
              assert.lengthOf(fake.written, 0);

              // Reapplying the exact same configuration resumes and finishes the interrupted target.
              blockSession = false;
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), ["one", "two"]);
              assert.equal((yield* service.getStatus).totalSynced, 2);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not overwrite disabled status when configure disables syncing during an in-flight syncNow",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        const sessionEntered = yield* Deferred.make<void>();
        const releaseSession = yield* Deferred.make<void>();
        let gateNextSession = false;
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            getSession: () =>
              Effect.gen(function* () {
                if (gateNextSession) {
                  gateNextSession = false;
                  yield* Deferred.succeed(sessionEntered, undefined);
                  yield* Deferred.await(releaseSession);
                }
                return fake.session;
              }),
            policy: allow(),
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.isTrue((yield* service.getStatus).enabled);

              gateNextSession = true;
              const manualSync = yield* service.syncNow().pipe(Effect.forkChild);
              yield* Deferred.await(sessionEntered);

              const disabling = yield* service
                .configure({ environmentId: "env1", enabled: false, mappings: [] })
                .pipe(Effect.forkChild);
              yield* Effect.yieldNow;
              yield* Deferred.succeed(releaseSession, undefined);

              yield* Fiber.join(disabling);
              yield* Fiber.join(manualSync);

              const status = yield* service.getStatus;
              assert.isFalse(status.enabled);
              assert.isNull(status.lastSyncedAt);
              assert.equal(status.totalSynced, 0);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains ownership history across environment removal and re-addition so Zen deletions still expire stale cookies",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-readd-" });
        const root = `${home}/Library/Application Support/zen`;
        const profile = `${root}/Profiles/zen.default`;
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
        );
        const database = `${profile}/cookies.sqlite`;
        const now = 1_750_000_000_000;
        yield* writeDatabase(database, [
          { host: "github.com", name: "user_session", value: "s1" },
          { host: ".github.com", name: "logged_in", value: "yes" },
        ]);

        const localSession = cookieSession({ nowMs: () => now });
        const remoteSession = cookieSession({ nowMs: () => now });
        yield* withService(
          {
            home,
            session: localSession.session,
            getSession: (scope) =>
              Effect.succeed(scope === "env-remote" ? remoteSession.session : localSession.session),
            policy: allow(),
            nowMs: () => now,
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping],
              });
              // Add an independent login cookie in remote that Zen never owned.
              yield* Effect.promise(() =>
                remoteSession.session.cookies.set({
                  url: "https://other.test/",
                  name: "independent",
                  value: "keep-me",
                  path: "/",
                  secure: true,
                  httpOnly: true,
                  sameSite: "lax",
                  expirationDate: 1_800_000_000,
                }),
              );

              // Remove env-remote from the catalog, sign out in Zen, and sync env-local.
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local"],
                enabled: true,
                mappings: [mapping],
              });
              yield* Effect.sync(() => {
                const db = new NodeSqlite.DatabaseSync(database);
                db.prepare("delete from moz_cookies where name = 'user_session'").run();
                db.prepare("update moz_cookies set value = 'no' where name = 'logged_in'").run();
                db.close();
              });
              yield* service.syncBeforeNavigate("env-local", "env-local");

              // Re-add env-remote: its retired ownership history lets initialSync expire user_session
              // while leaving the independent login intact.
              yield* service.configure({
                environmentId: "env-local",
                environmentIds: ["env-local", "env-remote"],
                enabled: true,
                mappings: [mapping],
              });
              const remoteLive = [...remoteSession.stored.values()]
                .map((cookie) => [cookie.domain, cookie.name, cookie.value] as const)
                .toSorted((a, b) => a.join(":").localeCompare(b.join(":")));
              assert.deepEqual(remoteLive, [
                [".github.com", "logged_in", "no"],
                ["other.test", "independent", "keep-me"],
              ]);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scopes syncBeforeNavigate and noteActivity to the matching partition mapping without copying or waking unrelated mappings",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenTwoProfileFixture();
        const defaultSession = cookieSession();
        const workSession = cookieSession();
        const defaultScope = BrowserSession.resolvePartitionScope("env-a", undefined).scope;
        const workScope = BrowserSession.resolvePartitionScope("env-a", "work").scope;
        const workMapping: ZenCookieAutoSyncMapping = {
          ...mapping,
          sourceProfileDirectory: "Profiles/zen.work",
          targetProfileId: "work",
        };
        let now = 0;
        const copiedProfiles: Array<string> = [];
        const pendingBackgroundSyncs: Array<() => void> = [];
        const nextBackgroundSync = () => {
          const done = new Promise<void>((resolve) => {
            pendingBackgroundSyncs.push(resolve);
          });
          return Effect.promise(() => done);
        };
        yield* withService(
          {
            home: fixture.home,
            session: defaultSession.session,
            getSession: (scope) =>
              Effect.succeed(scope === workScope ? workSession.session : defaultSession.session),
            policy: allow(),
            debounceMs: 20,
            nowMs: () => now,
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) {
                copiedProfiles.push(fromPath.includes("zen.work") ? "work" : "default");
              }
            },
            onBackgroundSyncComplete: () => {
              pendingBackgroundSyncs.shift()?.();
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env-a",
                environmentIds: ["env-a"],
                enabled: true,
                mappings: [mapping, workMapping],
              });
              assert.deepEqual(copiedProfiles.toSorted(), ["default", "work"]);
              copiedProfiles.length = 0;

              const defaultDatabase = `${fixture.home}/Library/Application Support/zen/Profiles/zen.default/cookies.sqlite`;
              const workDatabase = `${fixture.home}/Library/Application Support/zen/Profiles/zen.work/cookies.sqlite`;

              // Move past the idle window first so file writes do not race with active watcher timers.
              now = 6 * 60_000;
              const defaultNavIdleSkip = nextBackgroundSync();
              yield* insertCookies(defaultDatabase, [{ name: "default_nav", value: "v1" }]);
              yield* defaultNavIdleSkip;
              const workNavIdleSkip = nextBackgroundSync();
              yield* insertCookies(workDatabase, [{ name: "work_nav", value: "v1" }]);
              yield* workNavIdleSkip;
              assert.deepEqual(copiedProfiles, []);

              yield* service.syncBeforeNavigate(defaultScope, "env-a");
              assert.deepEqual(copiedProfiles, ["default"]);
              assert.include(
                defaultSession.written.map((cookie) => cookie.name),
                "default_nav",
              );
              assert.notInclude(
                workSession.written.map((cookie) => cookie.name),
                "work_nav",
              );

              // After default goes idle again, activity on the default partition catches up only default.
              copiedProfiles.length = 0;
              now = 12 * 60_000;
              const defaultIdleSkip = nextBackgroundSync();
              yield* insertCookies(defaultDatabase, [{ name: "default_idle", value: "v2" }]);
              yield* defaultIdleSkip;
              const workIdleSkip = nextBackgroundSync();
              yield* insertCookies(workDatabase, [{ name: "work_idle", value: "v2" }]);
              yield* workIdleSkip;
              assert.deepEqual(copiedProfiles, []);

              const defaultResumed = nextBackgroundSync();
              yield* service.noteActivity(defaultScope);
              yield* defaultResumed;
              assert.deepEqual(copiedProfiles, ["default"]);
              assert.include(
                defaultSession.written.map((cookie) => cookie.name),
                "default_idle",
              );
              assert.notInclude(
                workSession.written.map((cookie) => cookie.name),
                "work_idle",
              );

              // Later activity on the work partition catches up work independently.
              copiedProfiles.length = 0;
              const workResumed = nextBackgroundSync();
              yield* service.noteActivity(workScope);
              yield* workResumed;
              assert.deepEqual(copiedProfiles, ["work"]);
              assert.include(
                workSession.written.map((cookie) => cookie.name),
                "work_nav",
              );
              assert.include(
                workSession.written.map((cookie) => cookie.name),
                "work_idle",
              );
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
