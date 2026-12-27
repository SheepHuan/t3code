import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@t3tools/contracts";
import { VcsUnsupportedOperationError } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
  /** Propagate probe failures such as unreadable repositories instead of reading them as none. */
  readonly strict?: boolean;
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriver["Service"];
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriver["Service"], VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("t3/vcs/VcsDriverRegistry") {}

function normalizeDetectionKind(requestedKind: VcsDriverKind | "auto"): VcsDriverKind {
  return requestedKind === "auto" || requestedKind === "unknown" ? "git" : requestedKind;
}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const git = yield* GitVcsDriver.makeVcsDriver;
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriver["Service"]>> = {
    git,
  };

  const get: VcsDriverRegistry["Service"]["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No ${kind} VCS driver is registered.`,
        }),
      );
    }
    return Effect.succeed(driver);
  };

  type DetectionCacheEntry =
    | {
        readonly kind: "found";
        readonly handle: VcsDriverHandle;
        readonly gitEntries: ReadonlyArray<boolean>;
      }
    | { readonly kind: "absent" }
    | { readonly kind: "unreadable"; readonly error: VcsError }
    | null;

  const detectWithDriver = Effect.fn("VcsDriverRegistry.detectWithDriver", {
    attributes: routineSpan,
  })(function* (kind: VcsDriverKind, driver: VcsDriver.VcsDriver["Service"], cwd: string) {
    // Status, review and source control show a repository Git cannot read as none at all.
    // Strict callers (such as checkpoints) propagate the probe failure instead of skipping silently.
    return yield* driver.detectRepository(cwd).pipe(
      Effect.map((repository) =>
        repository
          ? ({
              kind: "found",
              handle: {
                kind,
                repository,
                driver,
              } satisfies VcsDriverHandle,
            } as const)
          : ({ kind: "absent" } as const),
      ),
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed({ kind: "unreadable", error } as const)
            : Effect.fail(error),
      }),
    );
  });

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: VcsRepositoryIdentity) =>
    Effect.all({
      gitEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  // T3 unsets inherited GIT_DIR and GIT_WORK_TREE and refuses implicit bare repositories, so without
  // a .git entry here or above Git finds nothing. Paths that cannot be read count as unknown.
  const hasNoGitEntry = Effect.fn("VcsDriverRegistry.hasNoGitEntry")(
    function* (cwd: string) {
      let folder = yield* fileSystem.realPath(cwd);
      while (!(yield* fileSystem.exists(path.join(folder, ".git")))) {
        const parent = path.dirname(folder);
        if (parent === folder) return true;
        folder = parent;
      }
      return false;
    },
    Effect.orElseSucceed(() => false),
  );

  // An `absent` entry is a cached "not a repository"; `unreadable` and `null` are never cached.
  const detectionCache = yield* Cache.makeWith<string, DetectionCacheEntry, VcsError>(
    (key) =>
      Effect.gen(function* () {
        const { cwd, kind } = parseDetectionCacheKey(key);
        const driver = yield* get(kind);
        const result = yield* detectWithDriver(kind, driver, cwd);
        if (result.kind === "unreadable") return result;
        if (result.kind === "absent") return (yield* hasNoGitEntry(cwd)) ? result : null;
        const disk = yield* readDiskState(cwd, result.handle.repository);
        return { kind: "found", handle: result.handle, gitEntries: disk?.gitEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) =>
          detected === null || detected.kind === "unreadable" ? Duration.zero : DETECTION_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const unwrapDetectionEntry = (
    entry: DetectionCacheEntry,
    strict: boolean,
  ): Effect.Effect<VcsDriverHandle | null, VcsError> => {
    if (entry === null || entry.kind === "absent") return Effect.succeed(null);
    if (entry.kind === "unreadable") {
      return strict ? Effect.fail(entry.error) : Effect.succeed(null);
    }
    return Effect.succeed(entry.handle);
  };

  const detect: VcsDriverRegistry["Service"]["detect"] = Effect.fn("VcsDriverRegistry.detect", {
    attributes: routineSpan,
  })(function* (input) {
    const strict = input.strict === true;
    const requestedKind = yield* projectConfig.resolveKind(input);
    // Share cached Git probes across explicit checkpoint checks ("git") and project auto-detection.
    const key = detectionCacheKey(input.cwd, normalizeDetectionKind(requestedKind));
    const cached = yield* Cache.get(detectionCache, key);
    if (cached === null || cached.kind === "unreadable") {
      return yield* unwrapDetectionEntry(cached, strict);
    }
    if (cached.kind === "absent") {
      if (yield* hasNoGitEntry(input.cwd)) return null;
    } else {
      const disk = yield* readDiskState(input.cwd, cached.handle.repository);
      if (
        disk?.repositoryOnDisk &&
        disk.gitEntries.length === cached.gitEntries.length &&
        disk.gitEntries.every((exists, index) => exists === cached.gitEntries[index])
      ) {
        return cached.handle;
      }
    }
    yield* Cache.invalidate(detectionCache, key);
    return yield* unwrapDetectionEntry(yield* Cache.get(detectionCache, key), strict);
  });

  // Like an unreadable one, a work tree Git redirects elsewhere reads as none; strict callers and resolve say why.
  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    input.strict === true
      ? detect(input)
      : detect(input).pipe(
          Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
        );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve", {
    attributes: routineSpan,
  })(function* (input) {
    const detected = yield* detect(input);
    if (detected) {
      return detected;
    }

    const requestedKind = input.requestedKind ?? "auto";
    return yield* new VcsUnsupportedOperationError({
      operation: "VcsDriverRegistry.resolve",
      kind: requestedKind === "auto" ? "unknown" : requestedKind,
      detail:
        requestedKind === "auto"
          ? `No supported VCS repository was detected at ${input.cwd}.`
          : `No ${requestedKind} repository was detected at ${input.cwd}.`,
    });
  });

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(VcsProjectConfig.layer),
);
