import type { ProjectId } from "@t3tools/contracts";
import {
  isRevertSubject,
  matchRemoteForRepository,
  matchesPullRequestNumber,
  normalizeGitTimestamp,
  normalizeMergeCommitSha,
  resolveMergeAnchor,
  type GitAnchorCommandResult,
  type GitAnchorRunner,
} from "@t3tools/source-control-meituan/shared/gitAnchor";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";

const FETCH_COOLDOWN_MS = 60_000;
const GIT_READ_TIMEOUT = "20 seconds" as const;
const GIT_FETCH_TIMEOUT = "20 seconds" as const;
const GIT_MAX_OUTPUT_BYTES = 4_000_000;
const FORTY_HEX = /^[0-9a-f]{40}$/u;
const MAX_FETCH_COOLDOWN_ENTRIES = 256;

export interface ResolvedPullRequestAnchor {
  readonly mergeCommitSha: string | null;
  readonly mergedAt: string | null;
  readonly headSha: string | null;
  readonly baseBranch: string | null;
  readonly cwd: string | null;
}

export type CommitDeploymentVerification =
  | { readonly status: "deployed" }
  | { readonly status: "not_deployed" }
  | {
      readonly status: "reverted";
      readonly revertCommitSha: string;
      readonly revertSubject: string;
      readonly prodCommitSha: string;
    }
  | {
      readonly status: "unverifiable";
      readonly reason: "invalid_sha" | "commit_not_found" | "no_repository";
    };

export interface ResolveMergedPullRequestAnchorInput {
  readonly projectId: ProjectId;
  readonly sourceWorktreePaths: ReadonlyArray<string>;
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha?: string | null;
  readonly baseBranch?: string | null;
  readonly prTitle?: string | null;
  readonly createdAt?: string | null;
  readonly forceRefresh?: boolean;
}

export interface VerifyCommitDeployedInput {
  readonly projectId: ProjectId;
  readonly sourceWorktreePaths: ReadonlyArray<string>;
  readonly repository: string;
  readonly prCommitSha: string;
  readonly headSha?: string | null;
  readonly prNumber?: number | null;
  readonly prTitle?: string | null;
  readonly baseBranch?: string | null;
  readonly prodCommitShas: ReadonlyArray<string>;
  readonly forceRefresh?: boolean;
}

export class DeliveryCommitVerificationService extends Context.Service<
  DeliveryCommitVerificationService,
  {
    readonly resolveMergedPullRequestAnchor: (
      input: ResolveMergedPullRequestAnchorInput,
    ) => Effect.Effect<ResolvedPullRequestAnchor, never>;
    readonly verifyCommitDeployed: (
      input: VerifyCommitDeployedInput,
    ) => Effect.Effect<CommitDeploymentVerification, never>;
  }
>()("t3/work-items/DeliveryCommitVerificationService") {}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const normalizeBranchName = (value: string | null | undefined, remote: string): string | null => {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const withoutPrefix = trimmed.replace(/^refs\/heads\//u, "");
  const withoutRemote = withoutPrefix.replace(new RegExp(`^${escapeRegExp(remote)}/`, "u"), "");
  return withoutRemote.length > 0 && !withoutRemote.startsWith("-") ? withoutRemote : null;
};

const referencesCommit = (text: string, sha: string): boolean => {
  const target = sha.trim().toLowerCase();
  if (target.length < 7) return false;
  const lower = text.toLowerCase();
  if (lower.includes(target)) return true;
  for (const match of lower.matchAll(/\b[0-9a-f]{7,40}\b/gu)) {
    if (target.startsWith(match[0])) return true;
  }
  return false;
};

const matchesStrictRevertTitle = (subject: string, title: string): boolean => {
  const trimmedTitle = title.trim();
  if (trimmedTitle.length === 0) return false;
  return new RegExp(
    `^revert\\s+["']${escapeRegExp(trimmedTitle)}(?:\\s*\\(#\\d+\\))?["']`,
    "iu",
  ).test(subject.trim());
};

type RawGitResult = GitAnchorCommandResult & { readonly truncated: boolean };

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const fetchCooldown = new Map<string, number>();
  const rememberFetchCooldown = (key: string, expiresAt: number, now: number) => {
    fetchCooldown.delete(key);
    fetchCooldown.set(key, expiresAt);
    if (fetchCooldown.size <= MAX_FETCH_COOLDOWN_ENTRIES) return;
    for (const [entryKey, entryExpiresAt] of fetchCooldown) {
      if (entryExpiresAt <= now) fetchCooldown.delete(entryKey);
    }
    while (fetchCooldown.size > MAX_FETCH_COOLDOWN_ENTRIES) {
      const oldestKey = fetchCooldown.keys().next().value;
      if (oldestKey === undefined) break;
      fetchCooldown.delete(oldestKey);
    }
  };

  const runGit = (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string | undefined;
      readonly timeout?: ProcessRunner.ProcessRunInput["timeout"];
    },
  ): Effect.Effect<RawGitResult, never> =>
    runner
      .run({
        command: "git",
        args,
        cwd,
        stdin: options?.stdin,
        env: { GIT_TERMINAL_PROMPT: "0" },
        timeout: options?.timeout ?? GIT_READ_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        outputMode: "truncate",
        maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.map((result): RawGitResult => ({
          exitCode: result.code === null ? null : Number(result.code),
          stdout: result.timedOut ? "" : result.stdout,
          stderr: result.stderr,
          truncated: result.stdoutTruncated,
        })),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            Effect.succeed<RawGitResult>({
              exitCode: null,
              stdout: "",
              stderr: "",
              truncated: false,
            }),
        ),
        Effect.orDie,
      );

  const createAnchorRunner =
    (cwd: string): GitAnchorRunner =>
    (input) =>
      runGit(cwd, input.args, { stdin: input.stdin }).pipe(
        Effect.map(({ exitCode, stdout, stderr }) => ({ exitCode, stdout, stderr })),
      );

  const collectCandidatePaths = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly sourceWorktreePaths: ReadonlyArray<string>;
  }) {
    const paths = new Set<string>();
    for (const candidate of input.sourceWorktreePaths) {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) paths.add(trimmed);
    }
    if (Option.isSome(projectStore)) {
      const project = yield* projectStore.value.get(input.projectId).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.succeed(Option.none<ProjectStore.ProjectRow>()),
        ),
        Effect.orDie,
      );
      if (Option.isSome(project)) {
        const row = project.value;
        const workspaceRoot = row.workspaceRoot.trim();
        if (workspaceRoot.length > 0) paths.add(workspaceRoot);
        for (const folder of row.trackedFolders ?? []) {
          const path = folder.path.trim();
          if (path.length > 0) paths.add(path);
        }
        for (const root of row.workspaceConfig?.roots ?? []) {
          const path = root.sourcePath.trim();
          if (path.length > 0) paths.add(path);
        }
      }
    }
    return [...paths];
  });

  const findRepository = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly sourceWorktreePaths: ReadonlyArray<string>;
    readonly repository: string;
  }) {
    const paths = yield* collectCandidatePaths(input);
    for (const cwd of paths) {
      const exists = yield* fs.exists(cwd).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const remotes = yield* runGit(cwd, ["remote", "-v"], { timeout: "10 seconds" });
      if (remotes.exitCode !== 0) continue;
      const match = matchRemoteForRepository(remotes.stdout, input.repository);
      if (match !== null) return { cwd, remote: match.name };
    }
    return null;
  });

  const fetchRemote = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly remote: string;
    readonly baseBranch: string | null;
    readonly forceRefresh: boolean;
  }) {
    const branch = normalizeBranchName(input.baseBranch, input.remote);
    const key = `${input.cwd}\0${input.remote}\0${branch ?? ""}`;
    const now = yield* Clock.currentTimeMillis;
    if (!input.forceRefresh) {
      const nextAt = fetchCooldown.get(key);
      if (nextAt !== undefined && now < nextAt) return false;
    }
    rememberFetchCooldown(key, now + FETCH_COOLDOWN_MS, now);
    const args =
      branch === null
        ? ["fetch", "--no-tags", "--quiet", input.remote]
        : [
            "fetch",
            "--no-tags",
            "--quiet",
            input.remote,
            `+refs/heads/${branch}:refs/remotes/${input.remote}/${branch}`,
          ];
    yield* runGit(input.cwd, args, { timeout: GIT_FETCH_TIMEOUT }).pipe(Effect.asVoid);
    return true;
  });

  const commitExists = (cwd: string, sha: string) =>
    runGit(cwd, ["cat-file", "-e", `${sha}^{commit}`], { timeout: "10 seconds" }).pipe(
      Effect.map((result) => result.exitCode === 0),
    );

  const resolveMergedPullRequestAnchor = Effect.fn(
    "DeliveryCommitVerificationService.resolveMergedPullRequestAnchor",
  )(function* (input: ResolveMergedPullRequestAnchorInput) {
    const normalizedHead = input.headSha?.trim().toLowerCase() || null;
    const baseBranch = input.baseBranch?.trim() || null;
    const empty = (cwd: string | null): ResolvedPullRequestAnchor => ({
      mergeCommitSha: null,
      mergedAt: null,
      headSha: normalizedHead,
      baseBranch,
      cwd,
    });
    const repository = yield* findRepository(input);
    if (repository === null) return empty(null);
    yield* fetchRemote({
      cwd: repository.cwd,
      remote: repository.remote,
      baseBranch,
      forceRefresh: input.forceRefresh === true,
    });
    const anchor = yield* resolveMergeAnchor({
      run: createAnchorRunner(repository.cwd),
      remote: repository.remote,
      baseBranch,
      headSha: normalizeMergeCommitSha(input.headSha),
      prNumber: input.prNumber,
      prTitle: input.prTitle ?? null,
      createdAt: normalizeGitTimestamp(input.createdAt),
      supportsStdin: true,
    });
    return {
      mergeCommitSha: anchor.mergeCommitSha,
      mergedAt: anchor.mergedAt,
      headSha: normalizedHead,
      baseBranch,
      cwd: repository.cwd,
    };
  });

  const detectRevert = Effect.fnUntraced(function* (input: {
    readonly runner: GitAnchorRunner;
    readonly prCommit: string;
    readonly headSha: string | null;
    readonly prodCommitSha: string;
    readonly prNumber: number | null;
    readonly prTitle: string | null;
  }) {
    const result = yield* input.runner({
      args: [
        "log",
        "--reverse",
        "--grep=^Revert",
        "--grep=This reverts commit",
        "--extended-regexp",
        "--regexp-ignore-case",
        "--format=%H%x00%s%x00%b%x1e",
        `${input.prCommit}..${input.prodCommitSha}`,
      ],
    });
    if (result.exitCode !== 0) return null;
    const title = input.prTitle?.trim() ?? "";
    let activeRevert: { readonly sha: string; readonly subject: string } | null = null;
    for (const raw of result.stdout.split("\x1e")) {
      const record = raw.replace(/^[\r\n]+/u, "").replace(/[\r\n]+$/u, "");
      if (record.length === 0) continue;
      const fields = record.split("\x00");
      const sha = fields[0]?.trim() ?? "";
      const subject = fields[1]?.trim() ?? "";
      const body = fields[2]?.trim() ?? "";
      if (sha.length === 0) continue;
      const message = `${subject}\n${body}`;
      if (
        activeRevert !== null &&
        (referencesCommit(message, activeRevert.sha) ||
          (isRevertSubject(subject) && matchesStrictRevertTitle(subject, activeRevert.subject)))
      ) {
        activeRevert = null;
        continue;
      }
      const revertsPr =
        referencesCommit(message, input.prCommit) ||
        (input.headSha !== null && referencesCommit(message, input.headSha)) ||
        (isRevertSubject(subject) &&
          ((input.prNumber !== null && matchesPullRequestNumber(message, input.prNumber)) ||
            (title.length > 0 && matchesStrictRevertTitle(subject, title))));
      if (revertsPr) activeRevert = { sha, subject };
    }
    return activeRevert;
  });

  const verifyCommitDeployed = Effect.fn("DeliveryCommitVerificationService.verifyCommitDeployed")(
    function* (input: VerifyCommitDeployedInput) {
      const prCommit = input.prCommitSha.trim().toLowerCase();
      const rawHeadSha = input.headSha?.trim().toLowerCase() || null;
      const headSha = rawHeadSha !== null && FORTY_HEX.test(rawHeadSha) ? rawHeadSha : null;
      const prodCommitShas = [
        ...new Set(input.prodCommitShas.map((value) => value.trim().toLowerCase()).filter(Boolean)),
      ];
      if (
        !FORTY_HEX.test(prCommit) ||
        prodCommitShas.length === 0 ||
        prodCommitShas.some((sha) => !FORTY_HEX.test(sha))
      )
        return { status: "unverifiable", reason: "invalid_sha" } as const;
      const repository = yield* findRepository(input);
      if (repository === null) return { status: "unverifiable", reason: "no_repository" } as const;
      const missingCommits = Effect.gen(function* () {
        const missing: Array<string> = [];
        const prPresent = yield* commitExists(repository.cwd, prCommit);
        if (!prPresent) missing.push(prCommit);
        const prodPresent = yield* Effect.forEach(
          prodCommitShas,
          (sha) =>
            commitExists(repository.cwd, sha).pipe(Effect.map((present) => ({ sha, present }))),
          { concurrency: 2 },
        );
        for (const entry of prodPresent) {
          if (!entry.present) missing.push(entry.sha);
        }
        return missing;
      });
      const initialMissing = yield* missingCommits;
      if (initialMissing.length > 0) {
        const fetched = yield* fetchRemote({
          cwd: repository.cwd,
          remote: repository.remote,
          baseBranch: input.baseBranch ?? null,
          forceRefresh: input.forceRefresh === true,
        });
        const missingAfterBase = yield* missingCommits;
        if (missingAfterBase.length > 0) {
          if (!fetched) return { status: "unverifiable", reason: "commit_not_found" } as const;
          const shaFetch = yield* runGit(
            repository.cwd,
            ["fetch", "--no-tags", "--quiet", repository.remote, ...missingAfterBase],
            { timeout: GIT_FETCH_TIMEOUT },
          );
          let stillMissing = yield* missingCommits;
          if (
            (shaFetch.exitCode !== 0 || stillMissing.length > 0) &&
            normalizeBranchName(input.baseBranch, repository.remote) !== null
          ) {
            yield* runGit(repository.cwd, ["fetch", "--no-tags", "--quiet", repository.remote], {
              timeout: GIT_FETCH_TIMEOUT,
            }).pipe(Effect.asVoid);
            stillMissing = yield* missingCommits;
          }
          if (stillMissing.length > 0)
            return { status: "unverifiable", reason: "commit_not_found" } as const;
        }
      }
      const repoRunner = createAnchorRunner(repository.cwd);
      for (const prodCommitSha of prodCommitShas) {
        const ancestor = yield* repoRunner({
          args: ["merge-base", "--is-ancestor", prCommit, prodCommitSha],
        });
        if (ancestor.exitCode === 1) return { status: "not_deployed" } as const;
        if (ancestor.exitCode !== 0)
          return { status: "unverifiable", reason: "commit_not_found" } as const;
        const revert = yield* detectRevert({
          runner: repoRunner,
          prCommit,
          headSha,
          prodCommitSha,
          prNumber: input.prNumber ?? null,
          prTitle: input.prTitle ?? null,
        });
        if (revert !== null)
          return {
            status: "reverted",
            revertCommitSha: revert.sha,
            revertSubject: revert.subject,
            prodCommitSha,
          } as const;
      }
      return { status: "deployed" } as const;
    },
  );

  return { resolveMergedPullRequestAnchor, verifyCommitDeployed };
});

export const layer = Layer.effect(DeliveryCommitVerificationService, make);
