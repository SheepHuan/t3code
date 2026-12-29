import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type OrchestrationV2AppThread, WorkspaceRootId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { makeMeituanReleaseScope } from "./MeituanReleaseScope.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer,
  WorkspaceRepositoryResolver.layer,
  WorkspaceFolders.layer,
).pipe(
  Layer.provideMerge(Layer.mergeAll(GitVcsDriver.layer, ProjectStore.layer, TaskFolderStore.layer)),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "release-scope-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "release-scope-" }));
  const env = {
    ...(yield* HostProcess.Environment),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(temp, "empty-config"),
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const run = (cwd: string, ...args: string[]) =>
    git.execute({ operation: "MeituanReleaseScope.test", cwd, args }).pipe(
      Effect.provideService(HostProcess.Environment, env),
      Effect.map(({ stdout }) => stdout.trim()),
    );
  const remote = path.join(temp, "remote");
  yield* run(temp, "init", "-b", "master", remote);
  yield* run(remote, "commit", "--allow-empty", "-m", "base");
  const clone = Effect.fn("MeituanReleaseScope.test.clone")(function* (
    name: string,
    url = `git@git.sankuai.com:SA/${name}.git`,
  ) {
    const cwd = path.join(temp, name);
    yield* run(temp, "clone", remote, cwd);
    yield* run(cwd, "remote", "set-url", "origin", url);
    yield* run(cwd, "config", `url.${remote}.insteadOf`, url);
    return cwd;
  });
  const commit = Effect.fn("MeituanReleaseScope.test.commit")(function* (
    cwd: string,
    name: string,
  ) {
    yield* fs.writeFileString(path.join(cwd, name), name);
    yield* run(cwd, "add", name);
    yield* run(cwd, "commit", "-m", name);
    return yield* run(cwd, "rev-parse", "HEAD");
  });
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* makeMeituanReleaseScope;
  const bind = Effect.fn("MeituanReleaseScope.test.bind")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    yield* projections.apply(threadCreatedEvent("created", thread));
    return scope.inspect(thread.id).pipe(Effect.provideService(HostProcess.Environment, env));
  });
  return { fs, path, temp, remote, run, clone, commit, bind };
});

it.live("inspects bound checkouts once, skips other hosts and refuses a replaced checkout", () =>
  Effect.gen(function* () {
    const { fs, path, run, clone, bind } = yield* fixture;
    const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
    const api = yield* clone("beidou-dcim", "https://git.sankuai.com/scm/SA/Beidou-DCIM.git");
    const docs = yield* clone("docs");
    const other = yield* clone("other", "git@git.sankuai.com.example.net:SA/other.git");
    yield* run(api, "switch", "-c", "feature/api");
    yield* run(api, "config", "status.showUntrackedFiles", "no");
    yield* fs.makeDirectory(path.join(api, "src"));
    yield* fs.writeFileString(path.join(api, "src", "new.txt"), "pending");
    yield* fs.writeFileString(path.join(other, "unrelated.txt"), "unrelated");
    const roots = [api, path.join(api, "src"), docs, other].map((sourcePath, index) => ({
      sourcePath,
      id: WorkspaceRootId.make(`root-${index}`),
      alias: `alias-${index}`,
      defaultSelected: true,
      description: "",
      accessIntent: "write" as const,
    }));
    const workspace = workspaceFixture(yield* resolver.resolve({ roots }));
    const read = yield* bind(workspaceThreadFixture(workspace));
    const headSha = yield* run(api, "rev-parse", "HEAD");
    assert.deepEqual(yield* read, [
      {
        repository: "sa/beidou-dcim",
        cwd: api,
        alias: "alias-0",
        branch: "feature/api",
        headSha,
        dirty: true,
        changed: true,
      },
      {
        repository: "sa/docs",
        cwd: docs,
        alias: "alias-2",
        branch: "master",
        headSha,
        dirty: false,
        changed: false,
      },
    ]);
    assert.equal(yield* run(api, "rev-parse", "HEAD"), headSha);
    assert.equal(yield* run(api, "status", "--porcelain", "-uall"), "?? src/new.txt");
    yield* fs.rename(api, `${api}-old`);
    yield* clone("beidou-dcim");
    assert.match((yield* read.pipe(Effect.flip)).message, /verify-identity/u);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "uses the task worktree, includes pushed changes and notices a subsequent remote merge",
  () =>
    Effect.gen(function* () {
      const { fs, path, temp, remote, run, clone, commit, bind } = yield* fixture;
      const source = yield* clone("backend");
      const folder = path.join(temp, "task");
      const cwd = path.join(folder, "backend");
      yield* run(source, "worktree", "add", "-b", "feature/api", cwd, "master");
      yield* fs.writeFileString(path.join(source, "unrelated"), "source only");
      const headSha = yield* commit(cwd, "api");
      yield* run(remote, "fetch", cwd, "refs/heads/feature/api:refs/heads/feature/api");
      yield* run(cwd, "fetch", "origin", "feature/api");
      yield* run(cwd, "branch", "--set-upstream-to=origin/feature/api");
      const thread = {
        ...workspaceThreadFixture(),
        projectWorkspaceRoot: source,
        worktreePath: folder,
      };
      const tasks = yield* TaskFolderStore.TaskFolderStore;
      yield* tasks.put({
        root: folder,
        projectId: thread.projectId,
        projectPath: folder,
        projectRoot: source,
        projectIsWorktree: false,
        anchor: source,
        repositories: [{ worktreePath: cwd, name: "api", repositoryPath: source }],
      });
      const read = yield* bind(thread);
      assert.deepEqual(yield* read, [
        {
          repository: "sa/backend",
          cwd,
          alias: "api",
          branch: "feature/api",
          headSha,
          dirty: false,
          changed: true,
        },
      ]);
      yield* run(remote, "merge", "--ff-only", "feature/api");
      assert.notEqual(yield* run(cwd, "rev-parse", "origin/master"), headSha);
      assert.equal((yield* read)[0]?.changed, false);
      yield* fs.rename(cwd, `${cwd}-old`);
      yield* fs.rename(yield* clone("unrelated"), cwd);
      assert.match((yield* read.pipe(Effect.flip)).message, /工作树与任务记录不符/u);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "ignores behind and empty branches and clean detached heads, blocking edits on unsafe heads",
  () =>
    Effect.gen(function* () {
      const { fs, path, remote, run, clone, commit, bind } = yield* fixture;
      const cwd = yield* clone("web", "ssh://git@git.sankuai.com:7999/SA/Web.git");
      const read = yield* bind({ ...workspaceThreadFixture(), worktreePath: cwd });
      yield* commit(remote, "upstream");
      assert.equal((yield* read)[0]?.changed, false);
      const pending = path.join(cwd, "pending");
      yield* fs.writeFileString(pending, "local");
      assert.match((yield* read.pipe(Effect.flip)).message, /sa\/web.*master/u);
      yield* run(cwd, "switch", "--detach");
      assert.match((yield* read.pipe(Effect.flip)).message, /sa\/web.*HEAD/u);
      yield* fs.remove(pending);
      assert.equal((yield* read)[0]?.changed, false);
      yield* run(cwd, "switch", "-c", "feature/no-content");
      yield* run(cwd, "commit", "--allow-empty", "-m", "empty");
      assert.equal((yield* read)[0]?.changed, false);
      yield* commit(cwd, "upstream");
      assert.equal((yield* read)[0]?.changed, false);
      yield* fs.rename(remote, `${remote}-offline`);
      assert.match((yield* read.pipe(Effect.flip)).message, /origin\/master/u);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
