import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ExitCode } from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures create real temporary git repositories.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures create real temporary git directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures create real temporary git directories.
import * as NodePath from "node:path";
import * as ProcessRunner from "../processRunner.ts";
import * as DeliveryCommitVerification from "./DeliveryCommitVerificationService.ts";

const projectId = ProjectId.make("project-anchors");

const testLayer = DeliveryCommitVerification.layer.pipe(
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(NodeServices.layer),
);

const gitEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T3 Test",
  GIT_AUTHOR_EMAIL: "t3-test@example.com",
  GIT_COMMITTER_NAME: "T3 Test",
  GIT_COMMITTER_EMAIL: "t3-test@example.com",
};

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitEnv,
  }).trim();

const writeAndCommit = (repo: string, file: string, content: string, message: string) => {
  NodeFS.writeFileSync(NodePath.join(repo, file), content);
  git(repo, ["add", file]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
};

const createFixture = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-anchor-"));
  const remotePath = NodePath.join(root, "git.sankuai.com", "team", "service");
  NodeFS.mkdirSync(NodePath.dirname(remotePath), { recursive: true });
  git(root, ["init", "--bare", "-b", "main", remotePath]);
  const repo = NodePath.join(root, "repo");
  git(root, ["init", "-b", "main", repo]);
  git(repo, ["remote", "add", "origin", remotePath]);
  const baseSha = writeAndCommit(repo, "README.md", "base\n", "base");
  git(repo, ["push", "origin", "main"]);
  return { root, remotePath, repo, baseSha };
};

const cleanup = (root: string) =>
  Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const mergeFeature = (fixture: ReturnType<typeof createFixture>) => {
  const { repo } = fixture;
  git(repo, ["checkout", "-b", "feature"]);
  const headSha = writeAndCommit(repo, "feature.txt", "feature\n", "add feature");
  git(repo, ["checkout", "main"]);
  git(repo, ["merge", "--no-ff", "feature", "-m", "Merge feature"]);
  const mergeCommitSha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["push", "origin", "main"]);
  return { headSha, mergeCommitSha };
};

it.live("resolves merge-commit, squash, and fast-forward anchors from a real checkout", () => {
  const fixture = createFixture();
  return Effect.gen(function* () {
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    const mergeAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 1,
      headSha,
      baseBranch: "main",
      prTitle: "add feature",
      createdAt: null,
      forceRefresh: true,
    });
    expect(mergeAnchor.mergeCommitSha).toBe(mergeCommitSha);
    expect(mergeAnchor.cwd).toBe(fixture.repo);
    expect(mergeAnchor.headSha).toBe(headSha);
    expect(mergeAnchor.baseBranch).toBe("main");
    expect(Number.isFinite(Date.parse(mergeAnchor.mergedAt ?? ""))).toBe(true);

    const abbreviatedAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 1,
      headSha: headSha.slice(0, 7),
      baseBranch: "main",
      prTitle: "add feature",
      createdAt: null,
      forceRefresh: true,
    });
    expect(abbreviatedAnchor.mergeCommitSha).toBe(mergeCommitSha);

    const flaggedBranchAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 1,
      headSha,
      baseBranch: "--upload-pack=evil",
      prTitle: "add feature",
      createdAt: null,
      forceRefresh: true,
    });
    expect(flaggedBranchAnchor.mergeCommitSha).toBe(mergeCommitSha);

    git(fixture.repo, ["checkout", "-b", "squash-feature", "main~1"]);
    const squashHeadSha = writeAndCommit(
      fixture.repo,
      "squash.txt",
      "squash\n",
      "add squash feature",
    );
    git(fixture.repo, ["checkout", "main"]);
    git(fixture.repo, ["merge", "--squash", "squash-feature"]);
    git(fixture.repo, ["commit", "-m", "Add squash feature (#2)"]);
    const squashCommitSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    git(fixture.repo, ["push", "origin", "main"]);
    const squashAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 2,
      headSha: squashHeadSha,
      baseBranch: "main",
      prTitle: "Add squash feature",
      createdAt: null,
      forceRefresh: true,
    });
    expect(squashAnchor.mergeCommitSha).toBe(squashCommitSha);
    expect(Number.isFinite(Date.parse(squashAnchor.mergedAt ?? ""))).toBe(true);

    git(fixture.repo, ["checkout", "-b", "patch-feature", "main"]);
    const patchHeadSha = writeAndCommit(fixture.repo, "patch.txt", "patch\n", "add patch feature");
    git(fixture.repo, ["checkout", "main"]);
    git(fixture.repo, ["merge", "--squash", "patch-feature"]);
    git(fixture.repo, ["commit", "-m", "Custom delivery patch title"]);
    const patchCommitSha = git(fixture.repo, ["rev-parse", "HEAD"]);
    git(fixture.repo, ["push", "origin", "main"]);
    const patchAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 3,
      headSha: patchHeadSha,
      baseBranch: "main",
      prTitle: "Custom delivery patch title",
      createdAt: null,
      forceRefresh: true,
    });
    expect(patchAnchor.mergeCommitSha).toBe(patchCommitSha);

    git(fixture.repo, ["checkout", "-b", "ff-feature"]);
    const ffHeadSha = writeAndCommit(fixture.repo, "ff.txt", "ff\n", "fast forward feature");
    git(fixture.repo, ["checkout", "main"]);
    git(fixture.repo, ["merge", "--ff-only", "ff-feature"]);
    git(fixture.repo, ["push", "origin", "main"]);
    const ffAnchor = yield* service.resolveMergedPullRequestAnchor({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prNumber: 4,
      headSha: ffHeadSha,
      baseBranch: "main",
      prTitle: "fast forward feature",
      createdAt: null,
      forceRefresh: true,
    });
    expect(ffAnchor.mergeCommitSha).toBe(ffHeadSha);
    expect(Number.isFinite(Date.parse(ffAnchor.mergedAt ?? ""))).toBe(true);
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});

it.live("verifies ancestry across every prod commit and detects reverts", () => {
  const fixture = createFixture();
  return Effect.gen(function* () {
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    const prodSha = writeAndCommit(fixture.repo, "release.txt", "release\n", "release");

    const deployed = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      prNumber: 1,
      prTitle: "add feature",
      baseBranch: "main",
      prodCommitShas: [prodSha],
      forceRefresh: true,
    });
    expect(deployed).toEqual({ status: "deployed" });

    const notDeployed = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      baseBranch: "main",
      prodCommitShas: [fixture.baseSha],
    });
    expect(notDeployed).toEqual({ status: "not_deployed" });

    const canary = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      baseBranch: "main",
      prodCommitShas: [prodSha, fixture.baseSha],
    });
    expect(canary).toEqual({ status: "not_deployed" });

    const revertSha = writeAndCommit(
      fixture.repo,
      "revert.txt",
      "revert\n",
      `Revert "Merge feature"\n\nThis reverts commit ${mergeCommitSha}.`,
    );
    const revertedBySha = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      prNumber: 1,
      baseBranch: "main",
      prodCommitShas: [revertSha],
    });
    expect(revertedBySha).toMatchObject({
      status: "reverted",
      revertCommitSha: revertSha,
      revertSubject: 'Revert "Merge feature"',
      prodCommitSha: revertSha,
    });

    const revertByNumberSha = writeAndCommit(
      fixture.repo,
      "revert-number.txt",
      "revert number\n",
      'Revert "Update service (#42)"',
    );
    const revertedByNumber = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      baseBranch: "main",
      prodCommitShas: [revertByNumberSha],
      prNumber: 42,
    });
    expect(revertedByNumber).toMatchObject({
      status: "reverted",
      revertCommitSha: revertByNumberSha,
      revertSubject: 'Revert "Update service (#42)"',
      prodCommitSha: revertByNumberSha,
    });

    const revertByTitleSha = writeAndCommit(
      fixture.repo,
      "revert-title.txt",
      "revert title\n",
      'Revert "Unique delivery title"',
    );
    const revertedByTitle = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      baseBranch: "main",
      prodCommitShas: [revertByTitleSha],
      prTitle: "Unique delivery title",
    });
    expect(revertedByTitle).toMatchObject({
      status: "reverted",
      revertCommitSha: revertByTitleSha,
      revertSubject: 'Revert "Unique delivery title"',
      prodCommitSha: revertByTitleSha,
    });

    writeAndCommit(
      fixture.repo,
      "revert-2.txt",
      "revert 2\n",
      `Revert "Merge feature"\n\nThis reverts commit ${mergeCommitSha}.`,
    );
    const unRevertedSha = writeAndCommit(
      fixture.repo,
      "unrevert.txt",
      "unrevert\n",
      'Revert "Revert "Merge feature""',
    );
    const reApplied = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [unRevertedSha],
    });
    expect(reApplied).toEqual({ status: "deployed" });
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});

it.live(
  "does not treat a revert whose quoted title merely contains a short PR title as reverting it",
  () => {
    const fixture = createFixture();
    return Effect.gen(function* () {
      const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
      const { mergeCommitSha } = mergeFeature(fixture);
      const revertSha = writeAndCommit(
        fixture.repo,
        "unrelated-revert.txt",
        "revert\n",
        'Revert "fix bug in billing"',
      );
      const result = yield* service.verifyCommitDeployed({
        projectId,
        sourceWorktreePaths: [fixture.repo],
        repository: fixture.remotePath,
        prCommitSha: mergeCommitSha,
        baseBranch: "main",
        prTitle: "fix bug",
        prodCommitShas: [revertSha],
      });
      expect(result).toEqual({ status: "deployed" });
    }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
  },
);

it.live("reports invalid sha, missing commit, and missing repository without throwing", () => {
  const fixture = createFixture();
  return Effect.gen(function* () {
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    const missing = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      baseBranch: "main",
      prodCommitShas: ["1".repeat(40)],
    });
    expect(missing).toEqual({ status: "unverifiable", reason: "commit_not_found" });

    const invalid = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      prodCommitShas: ["not-a-sha"],
    });
    expect(invalid).toEqual({ status: "unverifiable", reason: "invalid_sha" });

    const missingHead = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: "2".repeat(40),
      headSha: "not-a-sha",
      prodCommitShas: [mergeCommitSha],
    });
    expect(missingHead).toEqual({ status: "unverifiable", reason: "commit_not_found" });

    const ignoredInvalidHead = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha: "not-a-sha",
      baseBranch: "main",
      prodCommitShas: [mergeCommitSha],
    });
    expect(ignoredInvalidHead).toEqual({ status: "deployed" });

    const abbreviatedHead = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha: headSha.slice(0, 7),
      baseBranch: "main",
      prodCommitShas: [mergeCommitSha],
    });
    expect(abbreviatedHead).toEqual({ status: "deployed" });

    const noRepo = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [fixture.repo],
      repository: "someone/unrelated",
      prCommitSha: mergeCommitSha,
      headSha,
      prodCommitShas: [mergeCommitSha],
    });
    expect(noRepo).toEqual({ status: "unverifiable", reason: "no_repository" });
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});

it.live("fetches missing prod commits from the matched remote checkout", () => {
  const fixture = createFixture();
  const clone = NodePath.join(fixture.root, "clone");
  git(fixture.root, ["clone", fixture.remotePath, clone]);
  return Effect.gen(function* () {
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    const prodSha = writeAndCommit(
      fixture.repo,
      "remote-release.txt",
      "remote\n",
      "remote release",
    );
    git(fixture.repo, ["push", "origin", "main"]);
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const fetched = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [clone],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [prodSha],
      forceRefresh: true,
    });
    expect(fetched).toEqual({ status: "deployed" });
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});

const layerWithMergeBaseFailure = (mode: "exit" | "timeout") =>
  DeliveryCommitVerification.layer.pipe(
    Layer.provideMerge(
      Layer.unwrap(
        Effect.gen(function* () {
          const real = yield* ProcessRunner.ProcessRunner;
          return Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              input.command === "git" &&
              input.args[0] === "merge-base" &&
              input.args[1] === "--is-ancestor"
                ? Effect.succeed({
                    code: mode === "exit" ? ExitCode(128) : null,
                    stdout: "",
                    stderr: mode === "exit" ? "fatal: bad shallow boundary" : "",
                    timedOut: mode === "timeout",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : real.run(input),
          });
        }),
      ),
    ),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(NodeServices.layer),
  );

it.live.each([{ mode: "exit" as const }, { mode: "timeout" as const }])(
  "returns unverifiable when merge-base fails with $mode",
  ({ mode }) => {
    const fixture = createFixture();
    return Effect.gen(function* () {
      const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
      const { mergeCommitSha } = mergeFeature(fixture);
      const prodSha = writeAndCommit(fixture.repo, "release.txt", "release\n", "release");
      const result = yield* service.verifyCommitDeployed({
        projectId,
        sourceWorktreePaths: [fixture.repo],
        repository: fixture.remotePath,
        prCommitSha: mergeCommitSha,
        baseBranch: "main",
        prodCommitShas: [prodSha],
      });
      expect(result).toEqual({ status: "unverifiable", reason: "commit_not_found" });
    }).pipe(
      Effect.ensuring(cleanup(fixture.root)),
      Effect.provide(layerWithMergeBaseFailure(mode)),
    );
  },
);

it.live("respects the fetch cooldown when forceRefresh is false", () => {
  const fixture = createFixture();
  const clone = NodePath.join(fixture.root, "cooldown-clone");
  git(fixture.root, ["clone", fixture.remotePath, clone]);
  return Effect.gen(function* () {
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    const prodSha = writeAndCommit(fixture.repo, "cooldown-release.txt", "r1\n", "release 1");
    git(fixture.repo, ["push", "origin", "main"]);
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const first = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [clone],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [prodSha],
    });
    expect(first).toEqual({ status: "deployed" });

    const nextProdSha = writeAndCommit(fixture.repo, "cooldown-release-2.txt", "r2\n", "release 2");
    git(fixture.repo, ["push", "origin", "main"]);
    const throttled = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [clone],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [nextProdSha],
    });
    expect(throttled).toEqual({ status: "unverifiable", reason: "commit_not_found" });

    const refreshed = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [clone],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [nextProdSha],
      forceRefresh: true,
    });
    expect(refreshed).toEqual({ status: "deployed" });
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});

it.live("fetches and verifies a prod commit from a non-main release branch", () => {
  const fixture = createFixture();
  const clone = NodePath.join(fixture.root, "release-clone");
  return Effect.gen(function* () {
    const { headSha, mergeCommitSha } = mergeFeature(fixture);
    git(fixture.root, ["clone", fixture.remotePath, clone]);
    git(fixture.repo, ["checkout", "-b", "release/1.0"]);
    const releaseProdSha = writeAndCommit(
      fixture.repo,
      "release-branch.txt",
      "release branch\n",
      "release branch commit",
    );
    git(fixture.repo, ["push", "origin", "release/1.0"]);
    git(fixture.repo, ["checkout", "main"]);
    const service = yield* DeliveryCommitVerification.DeliveryCommitVerificationService;
    const result = yield* service.verifyCommitDeployed({
      projectId,
      sourceWorktreePaths: [clone],
      repository: fixture.remotePath,
      prCommitSha: mergeCommitSha,
      headSha,
      baseBranch: "main",
      prodCommitShas: [releaseProdSha],
      forceRefresh: true,
    });
    expect(result).toEqual({ status: "deployed" });
  }).pipe(Effect.ensuring(cleanup(fixture.root)), Effect.provide(testLayer));
});
