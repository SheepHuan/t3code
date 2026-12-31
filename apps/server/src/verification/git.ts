import { VerificationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export const verificationGit = Effect.fn("Verification.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) {
  const git = yield* VcsProcess.VcsProcess;
  const result = yield* git
    .run({
      operation: "Verification.git",
      command: "git",
      cwd,
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      ...(env ? { env } : {}),
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new VerificationError({
            code: "execution",
            reasonCode: "checkpoint_unavailable",
            message: "Verification Git operation failed.",
            cause,
          }),
      ),
    );
  if (result.stdoutTruncated || result.stdoutInvalidUtf8)
    return yield* new VerificationError({
      code: "execution",
      reasonCode: "candidate_incomplete",
      message: "Git returned incomplete verification data.",
    });
  return result.stdout;
});
