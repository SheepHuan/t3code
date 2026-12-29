import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { definition as meituan } from "@t3tools/source-control-meituan/shared/definition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";

class ReleaseScopeError extends Schema.TaggedError<ReleaseScopeError>()("ReleaseScopeError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.reason;
  }
}

interface Checkout {
  readonly cwd: string;
  readonly alias: string;
  readonly readOnly: boolean;
}

export const makeMeituanReleaseScope = Effect.gen(function* () {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const folders = yield* WorkspaceFolders.WorkspaceFolders;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const checkouts = Effect.fn("MeituanReleaseScope.checkouts")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const workspace = thread.workspace;
    if (workspace) {
      return yield* Effect.forEach(workspace.resources, (resource) =>
        Effect.gen(function* () {
          const cwd = resource.checkoutRoot;
          const bindings = workspace.bindings.filter((entry) => entry.resourceId === resource.id);
          if (!path.isAbsolute(cwd) || cwd !== resource.identity.checkoutRoot || !bindings[0]) {
            return yield* new ReleaseScopeError({ reason: "线程的仓库绑定无效，请检查工作区。" });
          }
          yield* resolver.verify(resource.identity);
          return {
            cwd,
            alias: bindings[0].alias,
            readOnly: bindings.some((entry) => entry.accessIntent !== "write"),
          };
        }),
      );
    }

    const projectRoot =
      thread.worktreePath === null
        ? Option.getOrUndefined(yield* projects.get(thread.projectId))?.workspaceRoot
        : undefined;
    const root = thread.worktreePath ?? thread.projectWorkspaceRoot ?? projectRoot;
    if (!root || !path.isAbsolute(root)) {
      return yield* new ReleaseScopeError({ reason: "找不到线程的工作目录。" });
    }
    const own = yield* fs.realPath(root);
    if (projectRoot && root !== projectRoot && (yield* fs.realPath(projectRoot)) !== own) {
      return yield* new ReleaseScopeError({ reason: "项目目录已变更，请先核对线程的工作区。" });
    }
    const tracked = yield* folders.forThread(thread);
    const candidates = tracked.folders.filter((folder) => folder.isGitRepository);
    // A task folder can be a plain directory inside an unrelated checkout.
    if (yield* fs.exists(path.join(own, ".git"))) {
      candidates.push({ path: own, name: path.basename(own), isGitRepository: true });
    }
    const unique = new Map<string, Checkout>();
    for (const folder of candidates) {
      if (!path.isAbsolute(folder.path)) {
        return yield* new ReleaseScopeError({ reason: "线程的仓库路径无效。" });
      }
      const cwd = yield* fs.realPath(folder.path);
      if (unique.has(cwd)) continue;
      const identity = yield* resolver.inspect(cwd);
      if (identity.checkoutRoot !== cwd) {
        return yield* new ReleaseScopeError({ reason: `${folder.name} 的工作树已失效。` });
      }
      if (folder.repositoryPath) {
        const source = yield* resolver.inspect(folder.repositoryPath);
        if (identity.commonDir !== source.commonDir || identity.gitDir === source.gitDir) {
          return yield* new ReleaseScopeError({
            reason: `${folder.name} 的工作树与任务记录不符。`,
          });
        }
      }
      unique.set(cwd, { cwd, alias: folder.name, readOnly: false });
    }
    return [...unique.values()];
  });

  const hasBranchChanges = Effect.fn("MeituanReleaseScope.hasBranchChanges")(function* (
    cwd: string,
    repository: string,
    headSha: string,
  ) {
    const { commitSha } = yield* git
      .fetchRefCommit({ cwd, remoteName: "origin", ref: "refs/heads/master" })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseScopeError({
              reason: `无法获取 ${repository} 的最新 origin/master。`,
              cause,
            }),
        ),
      );
    if (headSha === commitSha) return false;
    // Compare from the merge base to ignore upstream-only changes, then skip identical trees after a squash.
    for (const range of [`${commitSha}...${headSha}`, `${commitSha}..${headSha}`]) {
      const result = yield* git.execute({
        operation: "MeituanReleaseScope.diff",
        cwd,
        args: ["diff", "--quiet", "--no-ext-diff", "--no-textconv", range, "--"],
        allowNonZeroExit: true,
      });
      if (result.exitCode === 0) return false;
      if (result.exitCode !== 1) {
        return yield* new ReleaseScopeError({
          reason: `无法比较 ${repository} 与 origin/master 的差异。`,
        });
      }
    }
    return true;
  });

  const inspectCheckout = Effect.fn("MeituanReleaseScope.inspectCheckout")(function* ({
    cwd,
    alias,
    readOnly,
  }: Checkout) {
    const origin = yield* git.execute({
      operation: "MeituanReleaseScope.origin",
      cwd,
      args: ["config", "--null", "--get-all", "remote.origin.url"],
      allowNonZeroExit: true,
    });
    if (origin.exitCode === 1) return null;
    if (origin.exitCode !== 0 || origin.stdoutTruncated) {
      return yield* new ReleaseScopeError({ reason: `无法读取 ${alias} 的 origin 远端。` });
    }
    const remote = parseGitRemoteRepository(origin.stdout.split("\0")[0] ?? "", {
      keepGitSuffix: true,
    });
    if (!remote || remote.host !== meituan.publicHost) return null;
    const key = meituan.repositoryKeyFromRemote(`${remote.host}/${remote.path}`);
    if (!key) return yield* new ReleaseScopeError({ reason: `${alias} 的美团仓库地址无效。` });
    const repository = key.slice(remote.host.length + 1);
    // One status snapshot keeps the branch, its commit and local edits together.
    const status = yield* git.execute({
      operation: "MeituanReleaseScope.status",
      cwd,
      args: [
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "--untracked-files=normal",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    const headSha = /^# branch\.oid ([0-9a-f]{40}|[0-9a-f]{64})$/mu.exec(status.stdout)?.[1];
    const head = /^# branch\.head (.+)$/mu.exec(status.stdout)?.[1];
    if (!headSha || !head) {
      return yield* new ReleaseScopeError({ reason: `无法确认 ${repository} 的当前分支和提交。` });
    }
    const branch = head === "(detached)" ? "HEAD" : head;
    const dirty = status.stdoutTruncated || /^[^#\n]/mu.test(status.stdout);
    const changed = dirty || (yield* hasBranchChanges(cwd, repository, headSha));
    if (changed && readOnly) {
      return yield* new ReleaseScopeError({ reason: `${repository} 为只读仓库，无法发布改动。` });
    }
    if (changed && ["master", "main", "HEAD"].includes(branch)) {
      return yield* new ReleaseScopeError({
        reason: `${repository} 在 ${branch} 上有改动，请先切换到开发分支。`,
      });
    }
    return { repository, cwd, branch, headSha, dirty, changed, alias };
  });

  const inspect = Effect.fn("MeituanReleaseScope.inspect")(
    function* (threadId: ThreadId) {
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new ReleaseScopeError({ reason: "线程不存在或已归档。" });
      }
      if (
        thread.lineage.isolatedWorkspace &&
        (thread.workspace ? thread.workspace.mode !== "isolated" : !thread.worktreePath)
      ) {
        return yield* new ReleaseScopeError({ reason: "线程的独立工作树尚未就绪。" });
      }
      if (thread.lineage.readOnlyWorkspace) {
        return yield* new ReleaseScopeError({ reason: "只读线程无法发布改动。" });
      }
      const entries = yield* Effect.forEach(yield* checkouts(thread), inspectCheckout, {
        concurrency: 4,
      });
      return entries.filter((entry) => entry !== null);
    },
    Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
  );
  return { inspect };
});
