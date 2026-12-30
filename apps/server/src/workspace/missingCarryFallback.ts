import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const ManagedWorktreeSnapshotResources = Schema.fromJsonString(
  Schema.Struct({
    resources: Schema.Array(
      Schema.Struct({
        identity: Schema.Struct({
          checkoutRoot: Schema.String,
          commonDir: Schema.optional(Schema.String),
        }),
        branch: Schema.NullOr(Schema.String),
        commit: Schema.String,
        ref: Schema.String,
      }),
    ),
  }),
);

export type ManagedWorktreeSnapshotResource =
  (typeof ManagedWorktreeSnapshotResources.Type)["resources"][number] & {
    readonly scopedToThread?: boolean;
  };

const decodeManagedWorktreeSnapshotResources = Schema.decodeEffect(
  ManagedWorktreeSnapshotResources,
);

export type MissingCarryBaseResolution = {
  readonly baseRef: string;
  readonly recordedBaseRef: string;
  readonly source: "snapshot" | "saved-head" | "source-branch" | "default-fallback";
};

export interface SavedWorktreeHead {
  readonly savedRef: string;
  readonly refName: string;
}

/**
 * Returns false only when the path is confirmed missing (`NotFound`).
 * Permission or I/O errors fail instead of silently dropping uncommitted changes.
 */
export const checkoutExistsOrFail = Effect.fn("missingCarryFallback.checkoutExistsOrFail")(
  function* (fs: FileSystem.FileSystem, targetPath: string) {
    return yield* fs.stat(targetPath).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
    );
  },
);

/**
 * Resolves the nearest existing ancestor through symlinks and rejoins missing components
 * so removed checkout paths can still match realpath-canonical snapshot records.
 */
const canonicalMissingLocation = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  platform: NodeJS.Platform,
  target: string,
): Effect.Effect<string> => {
  const resolveUp = (candidate: string): Effect.Effect<string> =>
    fs.realPath(candidate).pipe(
      Effect.catch(() => {
        const parent = path.dirname(candidate);
        return parent === candidate
          ? Effect.succeed(candidate)
          : Effect.map(resolveUp(parent), (realParent) =>
              path.join(realParent, path.basename(candidate)),
            );
      }),
    );
  return resolveUp(path.resolve(target)).pipe(
    Effect.map((resolved) => (platform === "darwin" ? resolved.normalize("NFC") : resolved)),
  );
};

export const loadManagedWorktreeSnapshotResources = Effect.fn(
  "missingCarryFallback.loadSnapshotResources",
)(
  function* (sql: SqlClient.SqlClient, sourceThreadId: ThreadId) {
    const rows = yield* sql<{ payload_json: string }>`
      SELECT s.payload_json
      FROM managed_worktree_snapshot_threads AS st
      JOIN managed_worktree_snapshots AS s ON s.group_id = st.group_id
      WHERE st.thread_id = ${sourceThreadId}
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    const row = rows[0];
    if (row !== undefined) {
      const decoded = yield* decodeManagedWorktreeSnapshotResources(row.payload_json);
      return decoded.resources.map((resource) => ({ ...resource, scopedToThread: true }));
    }
    const allRows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM managed_worktree_snapshots
    `.pipe(NodeSqliteClient.readOnly);
    const fallbackResources: Array<ManagedWorktreeSnapshotResource> = [];
    for (const entry of allRows) {
      const decoded = yield* decodeManagedWorktreeSnapshotResources(entry.payload_json).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (decoded === null) continue;
      for (const resource of decoded.resources) {
        fallbackResources.push({ ...resource, scopedToThread: false });
      }
    }
    return fallbackResources as ReadonlyArray<ManagedWorktreeSnapshotResource>;
  },
  Effect.orElseSucceed(() => [] as ReadonlyArray<ManagedWorktreeSnapshotResource>),
);

export const findMatchingSnapshotResource = Effect.fn(
  "missingCarryFallback.findMatchingSnapshotResource",
)(function* (args: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly resources: ReadonlyArray<ManagedWorktreeSnapshotResource>;
  readonly checkoutRoot: string;
  readonly commonDir?: string | undefined;
}) {
  if (args.resources.length === 0) return undefined;
  const targetCheckout = yield* canonicalMissingLocation(
    args.fs,
    args.path,
    args.platform,
    args.checkoutRoot,
  );
  for (const entry of args.resources) {
    const entryCheckout = yield* canonicalMissingLocation(
      args.fs,
      args.path,
      args.platform,
      entry.identity.checkoutRoot,
    );
    if (entryCheckout === targetCheckout) return entry;
  }
  if (args.commonDir !== undefined) {
    const targetCommon = yield* canonicalMissingLocation(
      args.fs,
      args.path,
      args.platform,
      args.commonDir,
    );
    const matches: ManagedWorktreeSnapshotResource[] = [];
    for (const entry of args.resources) {
      if (entry.scopedToThread === false || entry.identity.commonDir === undefined) continue;
      const entryCommon = yield* canonicalMissingLocation(
        args.fs,
        args.path,
        args.platform,
        entry.identity.commonDir,
      );
      if (entryCommon === targetCommon) matches.push(entry);
    }
    if (matches.length === 1) return matches[0];
  }
  return undefined;
});

export interface MissingCarryBaseGitOps<E = unknown> {
  readonly resolveCommitSha: (cwd: string, refName: string) => Effect.Effect<string | null, never>;
  readonly resolvePublishedBranchRef: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, E>;
  readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string | null, never>;
  readonly resolveDefaultBranchName: (
    cwd: string,
    remoteName: string,
  ) => Effect.Effect<string | null, never>;
  readonly listLocalBranchNames: (cwd: string) => Effect.Effect<ReadonlyArray<string>, never>;
}

/**
 * Resolves a head ref saved by `git.removeKeepingHead` (`refs/t3/removed-worktrees/...`).
 * Matches `restoreMissingWorktree.addSavedCheckout` (live branch first, then savedRef) without
 * deleting the ref so the source thread can still resume later.
 */
export const resolveSavedWorktreeHeadBase = Effect.fn(
  "missingCarryFallback.resolveSavedWorktreeHeadBase",
)(function* (args: {
  readonly sourcePath: string;
  readonly savedHead: SavedWorktreeHead | null | undefined;
  readonly resolveCommitSha: (cwd: string, refName: string) => Effect.Effect<string | null, never>;
}) {
  const { sourcePath, savedHead, resolveCommitSha } = args;
  if (savedHead == null) return null;
  if (savedHead.refName !== savedHead.savedRef) {
    const branchRef = `refs/heads/${savedHead.refName}`;
    if ((yield* resolveCommitSha(sourcePath, branchRef)) !== null) {
      return {
        baseRef: branchRef,
        recordedBaseRef: savedHead.refName,
        source: "saved-head",
      } satisfies MissingCarryBaseResolution;
    }
  }
  const savedSha = yield* resolveCommitSha(sourcePath, savedHead.savedRef);
  if (savedSha !== null) {
    return {
      baseRef: savedSha,
      recordedBaseRef: savedHead.refName !== savedHead.savedRef ? savedHead.refName : savedSha,
      source: "saved-head",
    } satisfies MissingCarryBaseResolution;
  }
  return null;
});

/** Resolves fallback base when a fork's source checkout is missing: snapshot -> saved worktree head -> verified source branch -> default branch. */
export const resolveMissingCarryBase = Effect.fn("missingCarryFallback.resolveBase")(function* <
  E,
>(args: {
  readonly sourcePath: string;
  readonly defaultBaseRef: string | undefined;
  readonly verifiedSourceBranches: ReadonlyArray<string>;
  readonly snapshotResource: ManagedWorktreeSnapshotResource | undefined;
  readonly savedWorktreeHead?: SavedWorktreeHead | null | undefined;
  readonly git: MissingCarryBaseGitOps<E>;
}) {
  const {
    sourcePath,
    defaultBaseRef,
    verifiedSourceBranches,
    snapshotResource,
    savedWorktreeHead,
    git,
  } = args;
  if (snapshotResource !== undefined) {
    const snapshotSha = yield* git.resolveCommitSha(sourcePath, snapshotResource.ref);
    if (snapshotSha !== null) {
      return {
        baseRef: snapshotSha,
        recordedBaseRef: snapshotResource.branch ?? snapshotSha,
        source: "snapshot",
      } satisfies MissingCarryBaseResolution;
    }
    const commitSha = yield* git.resolveCommitSha(sourcePath, snapshotResource.commit);
    if (commitSha !== null) {
      return {
        baseRef: commitSha,
        recordedBaseRef: snapshotResource.branch ?? commitSha,
        source: "snapshot",
      } satisfies MissingCarryBaseResolution;
    }
    if (snapshotResource.branch !== null) {
      const branchRef = `refs/heads/${snapshotResource.branch}`;
      if ((yield* git.resolveCommitSha(sourcePath, branchRef)) !== null) {
        return {
          baseRef: branchRef,
          recordedBaseRef: snapshotResource.branch,
          source: "snapshot",
        } satisfies MissingCarryBaseResolution;
      }
    }
  }
  const savedHeadBase = yield* resolveSavedWorktreeHeadBase({
    sourcePath,
    savedHead: savedWorktreeHead,
    resolveCommitSha: git.resolveCommitSha,
  });
  if (savedHeadBase !== null) return savedHeadBase;
  const seen = new Set<string>();
  for (const candidate of verifiedSourceBranches) {
    if (!candidate || candidate === "HEAD" || seen.has(candidate)) continue;
    seen.add(candidate);
    const localRef = `refs/heads/${candidate}`;
    if ((yield* git.resolveCommitSha(sourcePath, localRef)) !== null) {
      return {
        baseRef: localRef,
        recordedBaseRef: candidate,
        source: "source-branch",
      } satisfies MissingCarryBaseResolution;
    }
    const publishedRef = yield* git.resolvePublishedBranchRef(sourcePath, candidate);
    if (publishedRef !== null && (yield* git.resolveCommitSha(sourcePath, publishedRef)) !== null) {
      return {
        baseRef: publishedRef,
        recordedBaseRef: publishedRef,
        source: "source-branch",
      } satisfies MissingCarryBaseResolution;
    }
  }
  if (
    defaultBaseRef !== undefined &&
    (yield* git.resolveCommitSha(sourcePath, defaultBaseRef)) !== null
  ) {
    return {
      baseRef: defaultBaseRef,
      recordedBaseRef: defaultBaseRef,
      source: "default-fallback",
    } satisfies MissingCarryBaseResolution;
  }
  const remoteName = yield* git.resolvePrimaryRemoteName(sourcePath);
  if (remoteName !== null) {
    const defaultBranch = yield* git.resolveDefaultBranchName(sourcePath, remoteName);
    if (defaultBranch !== null) {
      const localDefaultRef = `refs/heads/${defaultBranch}`;
      if ((yield* git.resolveCommitSha(sourcePath, localDefaultRef)) !== null) {
        return {
          baseRef: localDefaultRef,
          recordedBaseRef: defaultBranch,
          source: "default-fallback",
        } satisfies MissingCarryBaseResolution;
      }
      const remoteDefaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;
      if ((yield* git.resolveCommitSha(sourcePath, remoteDefaultRef)) !== null) {
        return {
          baseRef: remoteDefaultRef,
          recordedBaseRef: remoteDefaultRef,
          source: "default-fallback",
        } satisfies MissingCarryBaseResolution;
      }
    }
  }
  const localBranches = yield* git.listLocalBranchNames(sourcePath);
  const fallbackBranch =
    localBranches.find((name) => name === "main") ??
    localBranches.find((name) => name === "master") ??
    null;
  if (fallbackBranch !== null) {
    return {
      baseRef: `refs/heads/${fallbackBranch}`,
      recordedBaseRef: fallbackBranch,
      source: "default-fallback",
    } satisfies MissingCarryBaseResolution;
  }
  return {
    baseRef: "HEAD",
    recordedBaseRef: "HEAD",
    source: "default-fallback",
  } satisfies MissingCarryBaseResolution;
});
