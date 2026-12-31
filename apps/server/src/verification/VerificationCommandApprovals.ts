import { type VerificationApproveSpecInput, VerificationError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { computeRepoIdentitiesHash, computeSpecHash, normalizeVerificationSpec } from "./hash.ts";

export const isVerificationError = Schema.is(VerificationError);
export const approvalIdentity = Effect.fn("VerificationCommandApprovals.identity")(
  ({ projectId, spec }: VerificationApproveSpecInput) =>
    Effect.try({
      try: () => {
        const frozenSpec = normalizeVerificationSpec(spec);
        return {
          projectId,
          frozenSpec,
          digestVersion: frozenSpec.digestVersion,
          repoIdentitiesHash: computeRepoIdentitiesHash(frozenSpec.repositories),
          specHash: computeSpecHash({ projectId, spec: frozenSpec }),
        };
      },
      catch: (cause) =>
        isVerificationError(cause)
          ? cause
          : new VerificationError({
              code: "invalid_request",
              message: "Invalid verification spec.",
              cause,
            }),
    }),
);

export const approvalFailure = (cause: unknown) =>
  new VerificationError({
    code: "persistence",
    message: "Could not access verification approvals.",
    cause,
  });

export class VerificationCommandApprovals extends Context.Service<
  VerificationCommandApprovals,
  {
    readonly isApproved: (
      input: VerificationApproveSpecInput,
    ) => Effect.Effect<boolean, VerificationError>;
  }
>()("t3/verification/VerificationCommandApprovals") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return VerificationCommandApprovals.of({
    isApproved: Effect.fn("VerificationCommandApprovals.isApproved")(function* (input) {
      const { projectId, repoIdentitiesHash, digestVersion, specHash } =
        yield* approvalIdentity(input);
      const rows = yield* sql`
        SELECT 1 FROM verification_command_approvals
        WHERE project_id = ${projectId} AND repo_identities_hash = ${repoIdentitiesHash}
          AND digest_version = ${digestVersion} AND spec_hash = ${specHash} AND revoked_at IS NULL
      `.pipe(Effect.mapError(approvalFailure));
      return rows.length > 0;
    }),
  });
});
export const layer = Layer.effect(VerificationCommandApprovals, make);
