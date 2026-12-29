import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import {
  matchRemoteForRepository,
  normalizeGitTimestamp,
  resolveMergeAnchor,
  type GitAnchorCommandResult,
  type MergeAnchor,
} from "../shared/gitAnchor.ts";
import type * as Json from "./mcodeJson.ts";

const EMPTY_ANCHOR: MergeAnchor = { mergeCommitSha: null, mergedAt: null };

export const resolveLocalMergeAnchor = Effect.fn("mcodeMergeCommit.resolveLocalMergeAnchor")(
  function* (input: {
    readonly host: SourceControlHost.SourceControlHost["Service"] | null;
    readonly cwd: string;
    readonly repository: string;
    readonly pr: Json.PullRequest;
  }) {
    if (input.host === null) return EMPTY_ANCHOR;
    const host = input.host;
    const execute = (args: ReadonlyArray<string>): Effect.Effect<GitAnchorCommandResult, never> =>
      host.git
        .execute({
          operation: "getChangeRequest",
          cwd: input.cwd,
          args,
          allowNonZeroExit: true,
          routine: true,
        })
        .pipe(
          Effect.map((result) => ({
            exitCode: Number(result.exitCode),
            stdout: result.stdout,
            stderr: result.stderr,
          })),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () =>
              Effect.succeed({
                exitCode: 1,
                stdout: "",
                stderr: "",
              } satisfies GitAnchorCommandResult),
          ),
          Effect.orDie,
        );
    const remotes = yield* execute(["remote", "-v"]);
    if (remotes.exitCode !== 0) return EMPTY_ANCHOR;
    const match = matchRemoteForRepository(remotes.stdout, input.repository);
    if (match === null) return EMPTY_ANCHOR;
    return yield* resolveMergeAnchor({
      run: (command) => execute(command.args),
      remote: match.name,
      baseBranch: input.pr.toRef.branch,
      headSha: input.pr.fromRef.commitId,
      prNumber: input.pr.id,
      prTitle: input.pr.title,
      createdAt: normalizeGitTimestamp(input.pr.createdDate),
      supportsStdin: false,
    });
  },
);
