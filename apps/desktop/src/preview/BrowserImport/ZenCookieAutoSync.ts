// oxlint-disable effecttsgo/node-builtin-import -- fs.watch has no Effect wrapper; this service owns and closes the handles.
// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- debounce timers and user-facing timestamps run outside the Effect clock.
import type {
  BrowserImportSourceProfile,
  ZenCookieAutoSyncMapping,
  ZenCookieAutoSyncNowResult,
  ZenCookieAutoSyncSettings,
  ZenCookieAutoSyncStatus,
} from "@t3tools/contracts";
import { DEFAULT_ZEN_COOKIE_AUTO_SYNC } from "@t3tools/contracts";
import type { Cookie, Session } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeFS from "node:fs";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";
import { checkBrowserImportPolicy } from "./BrowserImport.ts";
import type { ImportedCookie } from "./CookieDatabase.ts";
import { readFirefoxCookies } from "./FirefoxCookies.ts";
import {
  BROWSER_IMPORT_SOURCES,
  listSourceProfiles,
  resolveCookieDatabase,
  sourcePathContext,
  type BrowserImportSourceDefinition,
} from "./Sources.ts";

/** A running browser flushes its WAL continuously; coalesce into at most one SQLite copy per 30s window. */
const DEBOUNCE_MS = 30_000;
/** Background watcher syncs stop once no preview navigation has touched the mapping for this long. */
const BACKGROUND_SYNC_IDLE_MS = 5 * 60_000;
const SYNC_BUDGET = "2 seconds";
const WATCHED_FILES: ReadonlySet<string> = new Set([
  "cookies.sqlite",
  "cookies.sqlite-wal",
  "cookies.sqlite-shm",
]);

export interface ZenCookieAutoSyncConfigureInput {
  /** The primary environment whose browser partitions receive the cookies. */
  readonly environmentId: string;
  /** Additional environments sharing this device's browser profiles; merged with `environmentId`. */
  readonly environmentIds?: ReadonlyArray<string> | undefined;
  readonly enabled: boolean;
  readonly mappings: ReadonlyArray<ZenCookieAutoSyncMapping>;
}

export interface ZenCookieAutoSyncOptions {
  /** Tests fold one real edit in milliseconds; production keeps the burst-folding default. */
  readonly debounceMs?: number;
  readonly getSession: BrowserSession.BrowserSession["Service"]["getSession"];
  readonly getPartition?: BrowserSession.BrowserSession["Service"]["getPartition"];
  /** Tests advance activity time without waiting; production uses the wall clock. */
  readonly nowMs?: () => number;
  /** Tests observe background watcher passes; production leaves this unset. */
  readonly onBackgroundSyncComplete?: () => void;
}

interface SyncedCookieRecord {
  readonly fingerprint: string;
  readonly cookie: ImportedCookie;
}

/** Maximum retired environments retained per mapping so re-adding an environment still removes Zen deletions. */
const MAX_RETIRED_TARGETS = 32;

interface ManagedPartitionTarget {
  readonly environmentId: string;
  session: Session | null;
  /** `mtime+size` of the database and WAL after the last complete sync; null after a failure. */
  fileFingerprint: string | null;
  /** Tracks a fingerprint that had skipped cookies so permanently rejected cookies retry at most once per file change. */
  skippedFingerprint: string | null;
  /** False until the first non-failed sync completes for this partition, so interrupted or on-demand setups resume. */
  initialized: boolean;
  /** Cookie identity to full-property fingerprint and attributes for cookies already written. */
  cookies: Map<string, SyncedCookieRecord>;
}

interface ManagedMapping {
  readonly mapping: ZenCookieAutoSyncMapping;
  /** Per-environment partitions fed by this single source database watcher. */
  readonly targets: Map<string, ManagedPartitionTarget>;
  /** Ownership history for retired environments so re-adding an environment still expires cookies deleted in Zen. */
  readonly retiredTargets: Map<string, Map<string, SyncedCookieRecord>>;
  /** Cached unique cookie count across active targets; updated only when ownership or membership changes. */
  syncedCookieCount: number;
  resolvedDatabasePath: string | null;
  watcher: NodeFS.FSWatcher | null;
  watchAttempted: boolean;
  /** macOS reports no directory event for an in-place WAL append, so files are watched too. */
  readonly fileWatchers: Map<string, NodeFS.FSWatcher>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Last configure, navigation, or visible-tab activity time; background watcher syncs go quiet after a long idle. */
  lastActivityAtMs: number;
  /** Set when a background watcher event was skipped while idle so returning to the browser catches up once. */
  missedWhileIdle: boolean;
  readonly semaphore: Semaphore.Semaphore;
  cancelled: boolean;
}

const createPartitionTarget = (
  environmentId: string,
  cookies: Map<string, SyncedCookieRecord> = new Map(),
): ManagedPartitionTarget => ({
  environmentId,
  session: null,
  fileFingerprint: null,
  skippedFingerprint: null,
  initialized: false,
  cookies,
});

const sameEnvironmentSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
};

const deduplicateEnvironmentIds = (
  environmentIds: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const unique: Array<string> = [];
  for (const candidate of environmentIds) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
};

const cookieKey = (cookie: ImportedCookie) =>
  `${cookie.url}\u0000${cookie.domain ?? ""}\u0000${cookie.name}\u0000${cookie.path}`;

const mappingSignature = (mapping: ZenCookieAutoSyncMapping) =>
  `${mapping.sourceId}\u0000${mapping.sourceProfileDirectory}\u0000${mapping.sourceContainerId}\u0000${mapping.targetProfileId}`;

const deduplicateMappings = (
  mappings: ReadonlyArray<ZenCookieAutoSyncMapping>,
): ReadonlyArray<ZenCookieAutoSyncMapping> => {
  const seen = new Set<string>();
  const unique: Array<ZenCookieAutoSyncMapping> = [];
  for (const mapping of mappings) {
    const signature = mappingSignature(mapping);
    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(mapping);
  }
  return unique;
};

const cookieFingerprint = (cookie: ImportedCookie) => JSON.stringify(cookie);

const cookieDomainForMatch = (
  cookie: ImportedCookie,
): { readonly domain: string; readonly hostOnly: boolean } => {
  if (cookie.domain !== undefined) {
    return { domain: cookie.domain.toLowerCase(), hostOnly: false };
  }
  try {
    return { domain: new URL(cookie.url).hostname.toLowerCase(), hostOnly: true };
  } catch {
    return { domain: "", hostOnly: true };
  }
};

const liveCookieIdentity = (domain: string, hostOnly: boolean, path: string, name: string) =>
  `${domain}\u0000${hostOnly ? "1" : "0"}\u0000${path}\u0000${name}`;

const cookieBareHost = (cookie: ImportedCookie): string => {
  const { domain } = cookieDomainForMatch(cookie);
  return domain.startsWith(".") ? domain.slice(1) : domain;
};

const isAffectedHost = (
  cookie: ImportedCookie,
  affectedBareHosts: ReadonlySet<string>,
  affectedDomainHosts: ReadonlySet<string>,
): boolean => {
  const host = cookieBareHost(cookie);
  if (host.length === 0) return false;
  if (affectedBareHosts.has(host)) return true;
  for (const domainHost of affectedDomainHosts) {
    if (host.endsWith(`.${domainHost}`)) return true;
  }
  if (cookie.domain !== undefined) {
    for (const affectedHost of affectedBareHosts) {
      if (affectedHost.endsWith(`.${host}`)) return true;
    }
  }
  return false;
};

const isExpiredCookie = (cookie: ImportedCookie, currentTimeMs: number): boolean =>
  cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= currentTimeMs;

const matchesLiveCookieValue = (
  cookie: ImportedCookie,
  liveCookies: ReadonlyMap<string, ReadonlyArray<Cookie>>,
): boolean => {
  const { domain, hostOnly } = cookieDomainForMatch(cookie);
  const candidates = liveCookies.get(
    liveCookieIdentity(domain, hostOnly, cookie.path || "/", cookie.name),
  );
  if (candidates === undefined) return false;
  return candidates.some(
    (candidate) =>
      candidate.value === cookie.value &&
      Boolean(candidate.secure) === cookie.secure &&
      Boolean(candidate.httpOnly) === cookie.httpOnly &&
      candidate.sameSite === cookie.sameSite &&
      (cookie.expirationDate === undefined || candidate.session !== true),
  );
};

const matchesLiveCookie = (
  cookie: ImportedCookie,
  liveCookies: ReadonlyMap<string, ReadonlyArray<Cookie>>,
  currentTimeMs: number,
): boolean => {
  // Already-expired rows in Zen's SQLite will not stay in Electron's store; avoid re-writing them on every Sync now.
  if (isExpiredCookie(cookie, currentTimeMs)) return true;
  return matchesLiveCookieValue(cookie, liveCookies);
};

const nowIso = () => new Date().toISOString();

const errorMessage = (cause: unknown) =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : "Cookie sync failed.";

class ZenCookieWriteError extends Schema.TaggedError<
  ZenCookieWriteError,
  { readonly brand: unique symbol }
>()("ZenCookieWriteError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "A synced cookie could not be written.";
  }
}

export interface ZenCookieInvalidationTarget {
  readonly partitions?: ReadonlyArray<string>;
  readonly session?: Session;
}

export class ZenCookieAutoSync extends Context.Service<
  ZenCookieAutoSync,
  {
    readonly configure: (input: ZenCookieAutoSyncConfigureInput) => Effect.Effect<void>;
    readonly syncNow: () => Effect.Effect<ZenCookieAutoSyncNowResult>;
    readonly syncBeforeNavigate: (
      scopeKey?: string | undefined,
      environmentId?: string | undefined,
    ) => Effect.Effect<void>;
    readonly noteActivity: (scopeKey?: string | undefined) => Effect.Effect<void>;
    readonly invalidateCookies: (target?: ZenCookieInvalidationTarget) => Effect.Effect<void>;
    readonly getStatus: Effect.Effect<ZenCookieAutoSyncStatus>;
  }
>()("@t3tools/desktop/preview/BrowserImport/ZenCookieAutoSync") {}

const make = Effect.fn("ZenCookieAutoSync.make")(function* (options: ZenCookieAutoSyncOptions) {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const nowMs = options.nowMs ?? Date.now;
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const getSession = options.getSession;
  // Fail closed on a policy that cannot be read. The policy service caches its own read, so
  // checking before every configure/sync is cheap and still notices a cached denial.
  const policyAllowed = checkBrowserImportPolicy(managedPolicy.read).pipe(
    Effect.as(true),
    Effect.catchTags({
      BrowserImportPolicyError: () => Effect.succeed(false),
    }),
  );
  const pathContext = yield* sourcePathContext;
  const platformContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const configureLock = yield* Semaphore.make(1);
  const statusRef = yield* Ref.make<ZenCookieAutoSyncStatus>({
    enabled: false,
    syncing: false,
    lastSyncedAt: null,
    lastImported: 0,
    totalSynced: 0,
    lastError: null,
  });

  let settings: ZenCookieAutoSyncSettings = DEFAULT_ZEN_COOKIE_AUTO_SYNC;
  let activeEnvironmentIds: ReadonlyArray<string> = [];
  let mappings: ReadonlyArray<ManagedMapping> = [];
  const mappingsBySignature = new Map<string, ManagedMapping>();
  let configGeneration = 0;
  let activeSyncs = 0;
  // Reuse the profile listing for the active configuration; configure and a vanished
  // database path invalidate it so profile edits are still noticed.
  let sourceProfilesCache = new Map<string, ReadonlyArray<BrowserImportSourceProfile>>();

  const definitionFor = (
    sourceId: ZenCookieAutoSyncMapping["sourceId"],
  ): BrowserImportSourceDefinition | undefined =>
    BROWSER_IMPORT_SOURCES.find((definition) => definition.id === sourceId);

  const disabledStatus = (): ZenCookieAutoSyncStatus => ({
    enabled: false,
    syncing: false,
    lastSyncedAt: null,
    lastImported: 0,
    totalSynced: 0,
    lastError: null,
  });

  const refreshMappingSyncedCount = (entry: ManagedMapping): void => {
    if (entry.targets.size === 0) {
      entry.syncedCookieCount = 0;
      return;
    }
    if (entry.targets.size === 1) {
      const [only] = entry.targets.values();
      entry.syncedCookieCount = only?.cookies.size ?? 0;
      return;
    }
    const keys = new Set<string>();
    for (const target of entry.targets.values()) {
      for (const key of target.cookies.keys()) keys.add(key);
    }
    entry.syncedCookieCount = keys.size;
  };

  const totalSyncedCookies = () =>
    mappings.reduce((sum, entry) => sum + entry.syncedCookieCount, 0);

  const createOrRestoreTarget = (
    entry: ManagedMapping,
    environmentId: string,
  ): ManagedPartitionTarget => {
    const retired = entry.retiredTargets.get(environmentId);
    if (retired !== undefined) entry.retiredTargets.delete(environmentId);
    return createPartitionTarget(
      environmentId,
      retired === undefined ? new Map() : new Map(retired),
    );
  };

  const closeMapping = (entry: ManagedMapping): void => {
    entry.cancelled = true;
    for (const target of entry.targets.values()) target.session = null;
    entry.targets.clear();
    entry.retiredTargets.clear();
    entry.syncedCookieCount = 0;
    if (entry.watcher !== null) {
      try {
        entry.watcher.close();
      } catch {
        // The directory may already be gone; closing twice is harmless elsewhere.
      }
      entry.watcher = null;
    }
    for (const watcher of entry.fileWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // The rotated file may already be gone.
      }
    }
    entry.fileWatchers.clear();
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const stopAll = () => {
    configGeneration += 1;
    for (const entry of mappings) closeMapping(entry);
    mappings = [];
    mappingsBySignature.clear();
    settings = DEFAULT_ZEN_COOKIE_AUTO_SYNC;
    activeEnvironmentIds = [];
    sourceProfilesCache = new Map();
  };

  const sourceProfilesFor = Effect.fnUntraced(function* (
    definition: BrowserImportSourceDefinition,
  ) {
    const cached = sourceProfilesCache.get(definition.id);
    if (cached !== undefined) return cached;
    const profiles = yield* listSourceProfiles(definition, pathContext, {
      includeCookieCounts: false,
      includeContainers: false,
    }).pipe(Effect.provide(platformContext));
    sourceProfilesCache.set(definition.id, profiles);
    return profiles;
  });

  const databasePath = Effect.fnUntraced(function* (mapping: ZenCookieAutoSyncMapping) {
    const definition = definitionFor(mapping.sourceId);
    if (definition === undefined) return undefined;
    if (!Number.isInteger(mapping.sourceContainerId) || mapping.sourceContainerId < 0)
      return undefined;
    // The mapping arrives over IPC and from saved settings; only a listed profile may be watched,
    // so a relative `../` or absolute path cannot point at an arbitrary database.
    const profiles = yield* sourceProfilesFor(definition);
    const profile = profiles.find(
      (candidate) => candidate.directory === mapping.sourceProfileDirectory,
    );
    if (profile === undefined) {
      // Drop the listing so a later configure or navigation rescans when profiles change.
      sourceProfilesCache.delete(definition.id);
      return undefined;
    }
    const database = yield* resolveCookieDatabase(definition, pathContext, profile.directory).pipe(
      Effect.provide(platformContext),
    );
    if (database === undefined) sourceProfilesCache.delete(definition.id);
    return database;
  });

  const resolveEntryDatabasePath = Effect.fnUntraced(function* (entry: ManagedMapping) {
    if (entry.resolvedDatabasePath !== null) return entry.resolvedDatabasePath;
    const resolved = yield* databasePath(entry.mapping);
    if (resolved !== undefined) entry.resolvedDatabasePath = resolved;
    return resolved;
  });

  const fileFingerprint = Effect.fn("ZenCookieAutoSync.fileFingerprint")(function* (
    database: string,
  ) {
    const fileSystem = yield* FileSystem.FileSystem.pipe(Effect.provide(platformContext));
    const stat = (path: string) =>
      fileSystem.stat(path).pipe(
        Effect.map((info) => {
          const mtime = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
          return `${mtime}:${info.size}`;
        }),
        Effect.orElseSucceed(() => "missing"),
      );
    const [main, wal] = yield* Effect.all([stat(database), stat(`${database}-wal`)]);
    return `${main}|${wal}`;
  });

  const sessionFor = Effect.fn("ZenCookieAutoSync.sessionFor")(function* (
    entry: ManagedMapping,
    target: ManagedPartitionTarget,
  ) {
    const partition = BrowserSession.resolvePartitionScope(
      target.environmentId,
      entry.mapping.targetProfileId,
    );
    if (!partition.persistent) return undefined;
    return yield* getSession(partition.scope, partition.persistent, partition.namespace);
  });

  const readLiveCookies = Effect.fnUntraced(function* (session: Session) {
    if (typeof session.cookies.get !== "function") return undefined;
    const cookies = yield* Effect.tryPromise({
      try: () => session.cookies.get({}),
      catch: (cause) => new ZenCookieWriteError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (cookies === undefined) return undefined;
    const byKey = new Map<string, Array<Cookie>>();
    for (const cookie of cookies) {
      const domain = (cookie.domain ?? "").toLowerCase();
      const hostOnly = cookie.hostOnly ?? !domain.startsWith(".");
      const key = liveCookieIdentity(domain, hostOnly, cookie.path || "/", cookie.name);
      const list = byKey.get(key);
      if (list === undefined) byKey.set(key, [cookie]);
      else list.push(cookie);
    }
    return byKey;
  });

  const writeCookies = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    target: ManagedPartitionTarget,
    cookies: ReadonlyArray<ImportedCookie>,
    reconcileLive = false,
  ) {
    const currentTimeMs = nowMs();
    const seenKeys = new Set<string>();
    const affectedBareHosts = new Set<string>();
    const affectedDomainHosts = new Set<string>();
    const recordAffectedHost = (cookie: ImportedCookie) => {
      const host = cookieBareHost(cookie);
      if (host.length === 0) return;
      affectedBareHosts.add(host);
      if (cookie.domain !== undefined) affectedDomainHosts.add(host);
    };
    const evaluated: Array<{
      readonly cookie: ImportedCookie;
      readonly key: string;
      readonly fingerprint: string;
      readonly changedInSource: boolean;
    }> = [];
    let changedCount = 0;
    for (const cookie of cookies) {
      const key = cookieKey(cookie);
      const fingerprint = cookieFingerprint(cookie);
      seenKeys.add(key);
      const changedInSource = target.cookies.get(key)?.fingerprint !== fingerprint;
      if (changedInSource) {
        changedCount += 1;
        recordAffectedHost(cookie);
      }
      evaluated.push({ cookie, key, fingerprint, changedInSource });
    }
    const expiredRemovedKeys: Array<string> = [];
    const activeRemovals: Array<{
      readonly key: string;
      readonly previous: SyncedCookieRecord;
    }> = [];
    for (const [key, previous] of target.cookies) {
      if (seenKeys.has(key)) continue;
      if (isExpiredCookie(previous.cookie, currentTimeMs)) {
        expiredRemovedKeys.push(key);
      } else {
        activeRemovals.push({ key, previous });
      }
    }

    const emptyResult = {
      imported: 0,
      importedKeys: new Set<string>(),
      removed: 0,
      skipped: 0,
      skippedKeys: new Set<string>(),
      failed: false,
    };
    if (
      (!reconcileLive || target.cookies.size === 0) &&
      changedCount === 0 &&
      activeRemovals.length === 0
    ) {
      if (expiredRemovedKeys.length > 0) {
        for (const key of expiredRemovedKeys) target.cookies.delete(key);
        refreshMappingSyncedCount(entry);
      }
      return emptyResult;
    }

    const session = yield* sessionFor(entry, target);
    if (entry.cancelled) return emptyResult;
    if (session === undefined) {
      const skippedKeys = new Set<string>();
      for (const item of evaluated) {
        if (reconcileLive || item.changedInSource) skippedKeys.add(item.key);
      }
      if (!reconcileLive) {
        for (const item of activeRemovals) skippedKeys.add(item.key);
      }
      return {
        imported: 0,
        importedKeys: new Set<string>(),
        removed: 0,
        skipped: skippedKeys.size,
        skippedKeys,
        failed: true,
      };
    }
    target.session = session;

    const shouldReconcileLive =
      target.cookies.size > 0 &&
      ((reconcileLive && cookies.length > 0) ||
        affectedBareHosts.size > 0 ||
        activeRemovals.length > 0);
    const liveCookies = shouldReconcileLive ? yield* readLiveCookies(session) : undefined;
    if (entry.cancelled) return emptyResult;

    const written = new Map<string, SyncedCookieRecord>();
    const removals: Array<{
      readonly key: string;
      readonly previous: SyncedCookieRecord;
    }> = [];
    const skippedKeys = new Set<string>();
    if (activeRemovals.length > 0) {
      if (liveCookies === undefined) {
        if (typeof session.cookies.get === "function") {
          for (const item of activeRemovals) {
            written.set(item.key, item.previous);
            skippedKeys.add(item.key);
          }
        }
      } else {
        for (const item of activeRemovals) {
          // Only delete cookies whose live value still matches what Zen last synced; keep independent logins intact.
          if (!matchesLiveCookieValue(item.previous.cookie, liveCookies)) continue;
          removals.push(item);
          recordAffectedHost(item.previous.cookie);
        }
      }
    }

    const pending: Array<{
      readonly cookie: ImportedCookie;
      readonly key: string;
      readonly fingerprint: string;
    }> = [];
    for (const item of evaluated) {
      if (item.changedInSource) {
        pending.push(item);
        continue;
      }
      if (reconcileLive) {
        const unchangedInTarget =
          liveCookies !== undefined && matchesLiveCookie(item.cookie, liveCookies, currentTimeMs);
        if (unchangedInTarget) {
          written.set(item.key, { fingerprint: item.fingerprint, cookie: item.cookie });
        } else {
          pending.push(item);
        }
        continue;
      }
      if (
        liveCookies !== undefined &&
        isAffectedHost(item.cookie, affectedBareHosts, affectedDomainHosts) &&
        !matchesLiveCookie(item.cookie, liveCookies, currentTimeMs)
      ) {
        // Reconcile sibling cookies on hosts Zen updated so rotated auth cookies do not mix with diverged target cookies.
        pending.push(item);
        continue;
      }
      written.set(item.key, { fingerprint: item.fingerprint, cookie: item.cookie });
    }

    const importedKeys = new Set<string>();
    let removed = 0;
    for (const item of removals) {
      if (entry.cancelled) {
        return {
          imported: importedKeys.size,
          importedKeys,
          removed,
          skipped: skippedKeys.size,
          skippedKeys,
          failed: false,
        };
      }
      const ok = yield* Effect.tryPromise({
        try: () =>
          session.cookies.set({
            url: item.previous.cookie.url,
            name: item.previous.cookie.name,
            value: "",
            ...(item.previous.cookie.domain === undefined
              ? {}
              : { domain: item.previous.cookie.domain }),
            path: item.previous.cookie.path,
            secure: item.previous.cookie.secure,
            httpOnly: item.previous.cookie.httpOnly,
            sameSite: item.previous.cookie.sameSite,
            // Past expiry deletes only this exact (domain/hostOnly, path, name) key without clobbering siblings.
            expirationDate: 1,
          }),
        catch: (cause) => new ZenCookieWriteError({ cause }),
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) {
        removed += 1;
      } else {
        skippedKeys.add(item.key);
        written.set(item.key, item.previous);
      }
    }

    for (const item of pending) {
      if (entry.cancelled) {
        return {
          imported: importedKeys.size,
          importedKeys,
          removed,
          skipped: skippedKeys.size,
          skippedKeys,
          failed: false,
        };
      }
      const ok = yield* Effect.tryPromise({
        try: () =>
          session.cookies.set({
            url: item.cookie.url,
            name: item.cookie.name,
            value: item.cookie.value,
            ...(item.cookie.domain === undefined ? {} : { domain: item.cookie.domain }),
            path: item.cookie.path,
            secure: item.cookie.secure,
            httpOnly: item.cookie.httpOnly,
            sameSite: item.cookie.sameSite,
            ...(item.cookie.expirationDate === undefined
              ? {}
              : { expirationDate: item.cookie.expirationDate }),
          }),
        catch: (cause) => new ZenCookieWriteError({ cause }),
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) {
        importedKeys.add(item.key);
        written.set(item.key, { fingerprint: item.fingerprint, cookie: item.cookie });
      } else {
        skippedKeys.add(item.key);
      }
    }
    if (entry.cancelled) {
      return {
        imported: importedKeys.size,
        importedKeys,
        removed,
        skipped: skippedKeys.size,
        skippedKeys,
        failed: false,
      };
    }
    target.cookies = written;
    refreshMappingSyncedCount(entry);
    if (importedKeys.size > 0 || removed > 0) {
      yield* Effect.tryPromise({
        try: () => session.cookies.flushStore(),
        catch: (cause) => new ZenCookieWriteError({ cause }),
      }).pipe(Effect.ignore);
    }
    return {
      imported: importedKeys.size,
      importedKeys,
      removed,
      skipped: skippedKeys.size,
      skippedKeys,
      failed: false,
    };
  });

  const syncEntry = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    force: boolean,
    background = false,
    targetEnvironmentIds?: ReadonlySet<string>,
  ) {
    const emptySync = {
      imported: 0,
      skipped: 0,
      changed: false,
      countChanged: false,
      failed: false,
      cancelled: false,
      failureCause: undefined as unknown,
    };
    if (entry.cancelled) return { ...emptySync, cancelled: true };
    return yield* entry.semaphore.withPermits(1)(
      Effect.gen(function* () {
        if (entry.cancelled) return { ...emptySync, cancelled: true };
        // A watcher-only pass while no preview has navigated recently would keep copying
        // SQLite every time the browser background-writes its WAL. Navigations and explicit
        // syncs still restore the background pass.
        if (background && nowMs() - entry.lastActivityAtMs >= BACKGROUND_SYNC_IDLE_MS) {
          entry.missedWhileIdle = true;
          return emptySync;
        }
        entry.missedWhileIdle = false;
        const selectedTargets =
          targetEnvironmentIds === undefined
            ? [...entry.targets.values()]
            : [...entry.targets.values()].filter((target) =>
                targetEnvironmentIds.has(target.environmentId),
              );
        if (selectedTargets.length === 0) return emptySync;
        const hadCachedPath = entry.resolvedDatabasePath !== null;
        let database = yield* resolveEntryDatabasePath(entry);
        if (database === undefined) {
          for (const target of selectedTargets) target.initialized = true;
          return emptySync;
        }
        let fingerprint = yield* fileFingerprint(database);
        if (fingerprint.startsWith("missing|") && hadCachedPath) {
          entry.resolvedDatabasePath = null;
          sourceProfilesCache.delete(entry.mapping.sourceId);
          database = yield* resolveEntryDatabasePath(entry);
          if (database === undefined) {
            for (const target of selectedTargets) target.initialized = true;
            return emptySync;
          }
          fingerprint = yield* fileFingerprint(database);
        }
        const staleTargets = force
          ? selectedTargets
          : selectedTargets.filter((target) => target.fileFingerprint !== fingerprint);
        if (staleTargets.length === 0) {
          for (const target of selectedTargets) target.initialized = true;
          return emptySync;
        }
        // Copy and read the source SQLite once, then fan out to every stale environment partition.
        const cookies = yield* readFirefoxCookies(database, {
          userContextId: entry.mapping.sourceContainerId,
        }).pipe(
          Effect.scoped,
          Effect.provide(platformContext),
          Effect.tapError(() =>
            Effect.sync(() => {
              entry.resolvedDatabasePath = null;
              sourceProfilesCache.delete(entry.mapping.sourceId);
            }),
          ),
        );
        if (entry.cancelled) return { ...emptySync, cancelled: true };
        const previousCount = entry.syncedCookieCount;
        const importedKeys = new Set<string>();
        const skippedKeys = new Set<string>();
        let changed = false;
        let failed = false;
        let failureCause: unknown;
        for (const target of staleTargets) {
          if (entry.cancelled) {
            return {
              imported: importedKeys.size,
              skipped: skippedKeys.size,
              changed,
              countChanged: entry.syncedCookieCount !== previousCount,
              failed,
              cancelled: true,
              failureCause,
            };
          }
          const writeOutcome = yield* writeCookies(entry, target, cookies, force).pipe(
            Effect.map((result) => ({ ok: true as const, result })),
            Effect.catch((cause) => Effect.succeed({ ok: false as const, cause })),
          );
          if (entry.cancelled) {
            return {
              imported: importedKeys.size,
              skipped: skippedKeys.size,
              changed,
              countChanged: entry.syncedCookieCount !== previousCount,
              failed,
              cancelled: true,
              failureCause,
            };
          }
          if (!writeOutcome.ok) {
            failed = true;
            if (failureCause === undefined) failureCause = writeOutcome.cause;
            target.fileFingerprint = null;
            target.skippedFingerprint = null;
            continue;
          }
          const result = writeOutcome.result;
          for (const key of result.importedKeys) importedKeys.add(key);
          for (const key of result.skippedKeys) skippedKeys.add(key);
          changed ||= result.imported > 0 || result.removed > 0;
          // Retry a partial write once on the same file fingerprint, then settle until the database changes
          // so permanently rejected cookies do not re-copy SQLite on every navigation or fs event.
          if (result.failed) {
            failed = true;
            target.fileFingerprint = null;
            target.skippedFingerprint = null;
          } else if (result.skipped > 0) {
            target.initialized = true;
            if (target.skippedFingerprint === fingerprint) {
              target.fileFingerprint = fingerprint;
            } else {
              target.fileFingerprint = null;
              target.skippedFingerprint = fingerprint;
            }
          } else {
            target.initialized = true;
            target.fileFingerprint = fingerprint;
            target.skippedFingerprint = null;
          }
        }
        return {
          imported: importedKeys.size,
          skipped: skippedKeys.size,
          changed,
          countChanged: entry.syncedCookieCount !== previousCount,
          failed,
          cancelled: false,
          failureCause,
        };
      }),
    );
  });

  const recordSuccess = (imported: number) =>
    Ref.update(statusRef, (status) => ({
      ...status,
      lastSyncedAt: nowIso(),
      lastImported: imported,
      totalSynced: totalSyncedCookies(),
      lastError: null,
    }));

  const recordFailure = (cause: unknown) =>
    Ref.update(statusRef, (status) => ({ ...status, lastError: errorMessage(cause) }));

  const runEntry = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    force: boolean,
    record = true,
    background = false,
    targetEnvironmentIds?: ReadonlySet<string>,
  ) {
    const generation = configGeneration;
    if (entry.cancelled) {
      return { imported: 0, skipped: 0, changed: false, failed: false, cancelled: true };
    }
    // The managed policy is re-read on every sync, so a watcher that fires after an admin denies
    // cookie import must stop the watchers instead of copying more cookies.
    if (!(yield* policyAllowed)) {
      if (entry.cancelled) {
        return { imported: 0, skipped: 0, changed: false, failed: false, cancelled: true };
      }
      const disable = Effect.gen(function* () {
        if (entry.cancelled) return;
        stopAll();
        yield* Ref.set(statusRef, disabledStatus());
      });
      yield* background ? configureLock.withPermits(1)(disable) : disable;
      return { imported: 0, skipped: 0, changed: false, failed: true, cancelled: false };
    }
    const outcome = yield* syncEntry(entry, force, background, targetEnvironmentIds).pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      Effect.catch((cause) => Effect.succeed({ ok: false as const, cause })),
    );
    if (entry.cancelled || (outcome.ok && outcome.result.cancelled)) {
      return { imported: 0, skipped: 0, changed: false, failed: false, cancelled: true };
    }
    const staleConfig = !settings.enabled || configGeneration !== generation;
    if (outcome.ok) {
      if (!staleConfig && outcome.result.failureCause !== undefined) {
        yield* recordFailure(outcome.result.failureCause);
      }
      if (outcome.result.failed) {
        if (record && !staleConfig) {
          const totalSynced = totalSyncedCookies();
          yield* Ref.update(statusRef, (status) =>
            status.totalSynced === totalSynced ? status : { ...status, totalSynced },
          );
        }
        return {
          imported: outcome.result.imported,
          skipped: outcome.result.skipped,
          changed: outcome.result.changed,
          failed: true,
          cancelled: staleConfig,
        };
      }
      if (record && !staleConfig && (outcome.result.changed || force)) {
        yield* recordSuccess(outcome.result.imported);
      } else if (record && !staleConfig && outcome.result.countChanged) {
        const totalSynced = totalSyncedCookies();
        yield* Ref.update(statusRef, (status) =>
          status.totalSynced === totalSynced ? status : { ...status, totalSynced },
        );
      }
      return {
        imported: outcome.result.imported,
        skipped: outcome.result.skipped,
        changed: outcome.result.changed,
        failed: false,
        cancelled: staleConfig,
      };
    }
    if (!staleConfig) yield* recordFailure(outcome.cause);
    return { imported: 0, skipped: 0, changed: false, failed: true, cancelled: staleConfig };
  });

  const scheduleSync = (entry: ManagedMapping) => {
    // Coalesce into the armed window instead of resetting: continuous WAL writes would starve a trailing timer.
    if (entry.cancelled || entry.timer !== null) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.cancelled) return;
      // A watcher callback is a runtime boundary; the captured context carries the platform services.
      Effect.runForkWith(platformContext)(
        runEntry(entry, false, true, true).pipe(
          Effect.tap(() => Effect.sync(() => options.onBackgroundSyncComplete?.())),
        ),
      );
    }, debounceMs);
    entry.timer.unref?.();
  };

  const closeFileWatcher = (entry: ManagedMapping, filePath: string) => {
    const watcher = entry.fileWatchers.get(filePath);
    if (watcher === undefined) return;
    entry.fileWatchers.delete(filePath);
    try {
      watcher.close();
    } catch {
      // The error handler that routed here may already have closed it.
    }
  };

  const watchFile = (entry: ManagedMapping, filePath: string) => {
    if (entry.cancelled || entry.fileWatchers.has(filePath)) return;
    let watcher: NodeFS.FSWatcher;
    try {
      watcher = NodeFS.watch(filePath, { persistent: false }, (eventType) => {
        if (entry.cancelled) return;
        scheduleSync(entry);
        // A rotated WAL is a new inode the old watch cannot follow; reattach now that it exists,
        // or let the directory watcher reattach it when Firefox recreates the file.
        if (eventType !== "rename") return;
        closeFileWatcher(entry, filePath);
        watchFile(entry, filePath);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      closeFileWatcher(entry, filePath);
      watchFile(entry, filePath);
    });
    entry.fileWatchers.set(filePath, watcher);
  };

  /** A live WAL is appended in place, which macOS never reports to its directory watcher. */
  const watchDatabaseFiles = (entry: ManagedMapping, database: string) => {
    watchFile(entry, database);
    const wal = `${database}-wal`;
    // SQLite removes the WAL after the last writer closes, so do not hold a watch on a dead path.
    if (NodeFS.existsSync(wal)) watchFile(entry, wal);
    else closeFileWatcher(entry, wal);
  };

  const watchEntry = Effect.fnUntraced(function* (entry: ManagedMapping) {
    const database = yield* resolveEntryDatabasePath(entry);
    if (database === undefined) {
      entry.watchAttempted = true;
      return;
    }
    const path = yield* Path.Path;
    yield* Effect.sync(() => {
      try {
        const watcher = NodeFS.watch(
          path.dirname(database),
          { persistent: false },
          (_event, file) => {
            if (entry.cancelled) return;
            if (file !== null && !WATCHED_FILES.has(String(file))) return;
            scheduleSync(entry);
            // Creation, rotation and deletion of the sidecars are only visible here.
            watchDatabaseFiles(entry, database);
          },
        );
        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {
            // Ignore: the watcher is unusable either way.
          }
          if (entry.watcher === watcher) entry.watcher = null;
        });
        entry.watcher = watcher;
        watchDatabaseFiles(entry, database);
      } catch {
        // A profile that vanished keeps its mapping; Sync now reports the read failure.
      }
      entry.watchAttempted = true;
    });
  });

  /** Enabling must copy the cookies already there; a watcher alone would wait for the next edit. */
  const initialSync = Effect.fnUntraced(function* (
    entries: ReadonlyArray<{
      readonly entry: ManagedMapping;
      readonly targetEnvironmentIds: ReadonlySet<string>;
    }>,
    generation: number,
  ) {
    let imported = 0;
    let failed = false;
    let cancelled = false;
    for (const { entry, targetEnvironmentIds } of entries) {
      const result = yield* runEntry(entry, true, false, false, targetEnvironmentIds);
      imported += result.imported;
      failed ||= result.failed;
      cancelled ||= result.cancelled;
    }
    if (cancelled || !settings.enabled || configGeneration !== generation) return;
    if (!failed) yield* recordSuccess(imported);
    else
      yield* Ref.update(statusRef, (status) => ({
        ...status,
        totalSynced: totalSyncedCookies(),
      }));
  });

  const configure = Effect.fn("ZenCookieAutoSync.configure")(function* (
    input: ZenCookieAutoSyncConfigureInput,
  ) {
    // Reject ephemeral/incognito target profiles at the service boundary so saved settings or IPC cannot sync into them.
    const persistentMappings = input.mappings.filter(
      (mapping) =>
        BrowserSession.resolvePartitionScope(input.environmentId, mapping.targetProfileId)
          .persistent,
    );
    if (!(yield* policyAllowed) || !input.enabled || persistentMappings.length === 0) {
      const existing = [...mappings];
      stopAll();
      // Serialize teardown against any in-flight write on removed mappings.
      for (const entry of existing) {
        yield* entry.semaphore.withPermits(1)(Effect.void);
      }
      yield* Ref.set(statusRef, disabledStatus());
      return;
    }
    const uniqueMappings = deduplicateMappings(persistentMappings);
    // An explicit environmentIds list comes from the full catalog; omitting it (e.g. from a
    // single-environment readCookies bootstrap) adds the environment without dropping others.
    const nextEnvironmentIds =
      input.environmentIds !== undefined
        ? deduplicateEnvironmentIds([input.environmentId, ...input.environmentIds])
        : deduplicateEnvironmentIds([...activeEnvironmentIds, input.environmentId]);
    if (nextEnvironmentIds.length === 0) {
      const existing = [...mappings];
      stopAll();
      for (const entry of existing) {
        yield* entry.semaphore.withPermits(1)(Effect.void);
      }
      yield* Ref.set(statusRef, disabledStatus());
      return;
    }

    const nextMappingSignatures = new Set(uniqueMappings.map(mappingSignature));
    const nextEnvironmentIdSet = new Set(nextEnvironmentIds);
    const membershipChanged =
      !settings.enabled ||
      !sameEnvironmentSet(activeEnvironmentIds, nextEnvironmentIds) ||
      mappings.length !== uniqueMappings.length ||
      mappings.some((entry) => !nextMappingSignatures.has(mappingSignature(entry.mapping)));

    // Only skip when membership matches AND every target finished initial sync (on-demand
    // registration or an interrupted bootstrap leaves uninitialized targets to finish here).
    if (
      !membershipChanged &&
      mappings.every(
        (entry) =>
          entry.watchAttempted && [...entry.targets.values()].every((target) => target.initialized),
      )
    ) {
      return;
    }

    // Reconcile removed mappings first, serializing teardown against in-flight writes.
    let removedAnyMapping = false;
    for (const [sig, existing] of mappingsBySignature.entries()) {
      if (nextMappingSignatures.has(sig)) continue;
      removedAnyMapping = true;
      existing.cancelled = true;
      yield* existing.semaphore.withPermits(1)(Effect.sync(() => closeMapping(existing)));
      mappingsBySignature.delete(sig);
    }
    if (removedAnyMapping) configGeneration += 1;

    // Reconcile surviving mappings in place so their watchers, pending debounce timers, and
    // semaphores survive catalog environment additions/removals intact.
    const nextMappings: Array<ManagedMapping> = [];
    for (const mapping of uniqueMappings) {
      const sig = mappingSignature(mapping);
      const existing = mappingsBySignature.get(sig);
      if (existing !== undefined) {
        yield* existing.semaphore.withPermits(1)(
          Effect.sync(() => {
            let targetsChanged = false;
            for (const [envId, target] of existing.targets) {
              if (nextEnvironmentIdSet.has(envId)) continue;
              if (target.cookies.size > 0) {
                if (
                  existing.retiredTargets.size >= MAX_RETIRED_TARGETS &&
                  !existing.retiredTargets.has(envId)
                ) {
                  const oldestKey = existing.retiredTargets.keys().next().value;
                  if (oldestKey !== undefined) existing.retiredTargets.delete(oldestKey);
                }
                existing.retiredTargets.set(envId, new Map(target.cookies));
              }
              target.session = null;
              existing.targets.delete(envId);
              targetsChanged = true;
            }
            for (const envId of nextEnvironmentIds) {
              if (existing.targets.has(envId)) continue;
              existing.targets.set(envId, createOrRestoreTarget(existing, envId));
              targetsChanged = true;
            }
            if (targetsChanged) {
              existing.lastActivityAtMs = nowMs();
              refreshMappingSyncedCount(existing);
            }
          }),
        );
        nextMappings.push(existing);
      } else {
        const semaphore = yield* Semaphore.make(1);
        const targets = new Map<string, ManagedPartitionTarget>();
        for (const envId of nextEnvironmentIds) {
          targets.set(envId, createPartitionTarget(envId));
        }
        const created: ManagedMapping = {
          mapping,
          targets,
          retiredTargets: new Map(),
          syncedCookieCount: 0,
          resolvedDatabasePath: null,
          watcher: null,
          watchAttempted: false,
          fileWatchers: new Map(),
          timer: null,
          lastActivityAtMs: nowMs(),
          missedWhileIdle: false,
          semaphore,
          cancelled: false,
        };
        mappingsBySignature.set(sig, created);
        nextMappings.push(created);
      }
    }

    const previousStatus = yield* Ref.get(statusRef);
    const hasSurvivingInitializedTarget = nextMappings.some((entry) =>
      [...entry.targets.values()].some((target) => target.initialized),
    );
    settings = { enabled: true, mappings: uniqueMappings };
    activeEnvironmentIds = nextEnvironmentIds;
    mappings = nextMappings;

    yield* Ref.set(statusRef, {
      enabled: true,
      syncing: activeSyncs > 0,
      lastSyncedAt: hasSurvivingInitializedTarget ? previousStatus.lastSyncedAt : null,
      lastImported: hasSurvivingInitializedTarget ? previousStatus.lastImported : 0,
      totalSynced: totalSyncedCookies(),
      lastError: null,
    });

    for (const entry of nextMappings) {
      if (!entry.watchAttempted || entry.watcher === null) {
        yield* watchEntry(entry).pipe(Effect.provide(platformContext));
      }
    }

    // Initialize every target that has not completed initial sync yet (new mappings, added
    // environments, uninitialized on-demand profiles, or targets interrupted by timeout).
    const initialTargets: Array<{
      readonly entry: ManagedMapping;
      readonly targetEnvironmentIds: ReadonlySet<string>;
    }> = [];
    for (const entry of nextMappings) {
      const uninitialized = new Set<string>();
      for (const target of entry.targets.values()) {
        if (!target.initialized) uninitialized.add(target.environmentId);
      }
      if (uninitialized.size > 0) {
        initialTargets.push({ entry, targetEnvironmentIds: uninitialized });
      }
    }
    if (initialTargets.length > 0) {
      yield* initialSync(initialTargets, configGeneration).pipe(Effect.provide(platformContext));
    }
  }, configureLock.withPermits(1));

  const withSyncingStatus = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        activeSyncs += 1;
      }).pipe(
        Effect.andThen(
          Ref.update(statusRef, (status) =>
            status.syncing ? status : { ...status, syncing: true },
          ),
        ),
      ),
      () => effect,
      () =>
        Effect.sync(() => {
          activeSyncs = Math.max(0, activeSyncs - 1);
          return activeSyncs === 0;
        }).pipe(
          Effect.flatMap((idle) =>
            idle
              ? Ref.update(statusRef, (status) =>
                  status.syncing ? { ...status, syncing: false } : status,
                )
              : Effect.void,
          ),
        ),
    );

  const snapshotTargets = (scopeKey?: string, environmentId?: string) =>
    configureLock.withPermits(1)(
      Effect.gen(function* () {
        if (!settings.enabled || mappings.length === 0) {
          return {
            generation: configGeneration,
            targets: [] as ReadonlyArray<{
              readonly entry: ManagedMapping;
              readonly targetEnvironmentIds: ReadonlySet<string> | undefined;
            }>,
          };
        }
        // Register an environment on demand when a preview opens before the catalog bridge pushes it.
        // Newly added targets stay `initialized: false` until synced, so an authoritative configure
        // still completes any other profile mappings for the same environment.
        const trimmedEnvironmentId = environmentId?.trim();
        if (
          trimmedEnvironmentId !== undefined &&
          trimmedEnvironmentId.length > 0 &&
          !activeEnvironmentIds.includes(trimmedEnvironmentId)
        ) {
          activeEnvironmentIds = deduplicateEnvironmentIds([
            ...activeEnvironmentIds,
            trimmedEnvironmentId,
          ]);
          for (const entry of mappings) {
            if (
              BrowserSession.resolvePartitionScope(
                trimmedEnvironmentId,
                entry.mapping.targetProfileId,
              ).persistent
            ) {
              yield* entry.semaphore.withPermits(1)(
                Effect.sync(() => {
                  if (entry.cancelled || entry.targets.has(trimmedEnvironmentId)) return;
                  entry.targets.set(
                    trimmedEnvironmentId,
                    createOrRestoreTarget(entry, trimmedEnvironmentId),
                  );
                  refreshMappingSyncedCount(entry);
                }),
              );
            }
          }
        }
        if (scopeKey === undefined) {
          return {
            generation: configGeneration,
            targets: mappings.map((entry) => ({
              entry,
              targetEnvironmentIds: undefined as ReadonlySet<string> | undefined,
            })),
          };
        }
        const matched: Array<{
          readonly entry: ManagedMapping;
          readonly targetEnvironmentIds: ReadonlySet<string>;
        }> = [];
        for (const entry of mappings) {
          const matchingEnvIds = new Set<string>();
          for (const envId of entry.targets.keys()) {
            if (
              BrowserSession.resolvePartitionScope(envId, entry.mapping.targetProfileId).scope ===
              scopeKey
            ) {
              matchingEnvIds.add(envId);
            }
          }
          if (matchingEnvIds.size > 0) {
            matched.push({ entry, targetEnvironmentIds: matchingEnvIds });
          }
        }
        return { generation: configGeneration, targets: matched };
      }),
    );

  const syncBeforeNavigate = Effect.fn("ZenCookieAutoSync.syncBeforeNavigate")(function* (
    scopeKey?: string,
    environmentId?: string,
  ) {
    yield* Effect.gen(function* () {
      const { targets } = yield* snapshotTargets(scopeKey, environmentId);
      if (targets.length === 0) return;
      if (!(yield* policyAllowed)) {
        yield* configureLock.withPermits(1)(
          Effect.gen(function* () {
            stopAll();
            yield* Ref.set(statusRef, disabledStatus());
          }),
        );
        return;
      }
      const activityAt = nowMs();
      for (const { entry } of targets) {
        entry.lastActivityAtMs = activityAt;
        entry.missedWhileIdle = false;
      }
      yield* withSyncingStatus(
        Effect.forEach(
          targets,
          ({ entry, targetEnvironmentIds }) =>
            runEntry(entry, false, true, false, targetEnvironmentIds),
          { concurrency: 1 },
        ),
      );
    }).pipe(Effect.timeoutOption(SYNC_BUDGET), Effect.asVoid);
  });

  const noteActivity = (scopeKey?: string) =>
    Effect.sync(() => {
      if (!settings.enabled || mappings.length === 0) return;
      const activityAt = nowMs();
      for (const entry of mappings) {
        if (entry.cancelled) continue;
        if (
          scopeKey !== undefined &&
          ![...entry.targets.keys()].some(
            (envId) =>
              BrowserSession.resolvePartitionScope(envId, entry.mapping.targetProfileId).scope ===
              scopeKey,
          )
        ) {
          continue;
        }
        entry.lastActivityAtMs = activityAt;
        if (!entry.missedWhileIdle) continue;
        entry.missedWhileIdle = false;
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        Effect.runForkWith(platformContext)(
          runEntry(entry, false, true, true).pipe(
            Effect.tap(() => Effect.sync(() => options.onBackgroundSyncComplete?.())),
          ),
        );
      }
    });

  const syncNow = Effect.fn("ZenCookieAutoSync.syncNow")(function* () {
    const { generation, targets } = yield* snapshotTargets();
    if (targets.length === 0)
      return { imported: 0, totalSynced: 0, skipped: 0, syncedAt: nowIso() };
    if (!(yield* policyAllowed)) {
      yield* configureLock.withPermits(1)(
        Effect.gen(function* () {
          stopAll();
          yield* Ref.set(statusRef, disabledStatus());
        }),
      );
      return { imported: 0, totalSynced: 0, skipped: 0, syncedAt: nowIso() };
    }
    const activityAt = nowMs();
    for (const { entry } of targets) {
      entry.lastActivityAtMs = activityAt;
      entry.missedWhileIdle = false;
    }
    return yield* withSyncingStatus(
      Effect.gen(function* () {
        let imported = 0;
        let skipped = 0;
        let failed = false;
        let cancelled = false;
        for (const { entry } of targets) {
          const result = yield* runEntry(entry, true, false);
          imported += result.imported;
          skipped += result.skipped;
          failed ||= result.failed;
          cancelled ||= result.cancelled;
        }
        const totalSynced = totalSyncedCookies();
        if (cancelled || !settings.enabled || configGeneration !== generation) {
          return { imported, totalSynced, skipped, syncedAt: nowIso() };
        }
        // One aggregate write: a later mapping that imports nothing must not zero an earlier count,
        // and a failed mapping keeps its recorded error instead of a success clearing it.
        if (!failed) yield* recordSuccess(imported);
        else yield* Ref.update(statusRef, (status) => ({ ...status, totalSynced }));
        return { imported, totalSynced, skipped, syncedAt: nowIso() };
      }),
    );
  });

  const matchesInvalidation = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    partitionTarget: ManagedPartitionTarget,
    target: ZenCookieInvalidationTarget | undefined,
  ) {
    if (target === undefined || (target.partitions === undefined && target.session === undefined)) {
      return true;
    }
    if (target.session !== undefined && partitionTarget.session === target.session) return true;
    if (target.partitions === undefined) return false;
    if (options.getPartition === undefined) return true;
    const scope = BrowserSession.resolvePartitionScope(
      partitionTarget.environmentId,
      entry.mapping.targetProfileId,
    );
    const partition = yield* options
      .getPartition(scope.scope, scope.persistent, scope.namespace)
      .pipe(Effect.orElseSucceed(() => undefined));
    return partition === undefined || target.partitions.includes(partition);
  });

  const invalidateCookies = Effect.fn("ZenCookieAutoSync.invalidateCookies")(function* (
    target?: ZenCookieInvalidationTarget,
  ) {
    if (mappings.length === 0) return;
    const clearAll =
      target === undefined || (target.partitions === undefined && target.session === undefined);
    for (const entry of mappings) {
      yield* entry.semaphore.withPermits(1)(
        Effect.gen(function* () {
          let changed = false;
          for (const partitionTarget of entry.targets.values()) {
            if (!(yield* matchesInvalidation(entry, partitionTarget, target))) continue;
            partitionTarget.fileFingerprint = null;
            partitionTarget.skippedFingerprint = null;
            if (partitionTarget.cookies.size > 0) {
              partitionTarget.cookies.clear();
              changed = true;
            }
          }
          if (clearAll) {
            entry.retiredTargets.clear();
          } else if (target.partitions !== undefined) {
            for (const envId of entry.retiredTargets.keys()) {
              if (options.getPartition === undefined) {
                entry.retiredTargets.delete(envId);
                continue;
              }
              const scope = BrowserSession.resolvePartitionScope(
                envId,
                entry.mapping.targetProfileId,
              );
              const partition = yield* options
                .getPartition(scope.scope, scope.persistent, scope.namespace)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (partition === undefined || target.partitions.includes(partition)) {
                entry.retiredTargets.delete(envId);
              }
            }
          }
          if (changed) refreshMappingSyncedCount(entry);
        }),
      );
    }
    const totalSynced = totalSyncedCookies();
    yield* Ref.update(statusRef, (status) =>
      status.totalSynced === totalSynced ? status : { ...status, totalSynced },
    );
  }, configureLock.withPermits(1));

  yield* Effect.addFinalizer(() => Effect.sync(stopAll));

  return ZenCookieAutoSync.of({
    configure,
    syncNow,
    syncBeforeNavigate,
    noteActivity,
    invalidateCookies,
    getStatus: Ref.get(statusRef),
  });
});

export const layerWithOptions = (options: ZenCookieAutoSyncOptions) =>
  Layer.effect(ZenCookieAutoSync, make(options));

export const layer = Layer.effect(
  ZenCookieAutoSync,
  Effect.flatMap(BrowserSession.BrowserSession, (browserSession) =>
    make({
      getSession: browserSession.getSession,
      getPartition: browserSession.getPartition,
    }),
  ),
);
