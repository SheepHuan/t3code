import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Source = Schema.Literals(["master", "latest-tag"]);
const RepairLimit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }));
const Releases = Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100));
export const MeituanReleaseDefaults = Schema.Record(
  TrimmedNonEmptyString,
  Schema.Struct({
    releases: Releases,
    source: Source,
    repairLimit: RepairLimit,
  }),
);

export const MeituanReleasePreviewInput = Schema.Struct({ threadId: ThreadId });
export const MeituanReleasePreview = Schema.Struct({
  activeRunId: Schema.NullOr(Schema.String),
  repositories: Schema.Array(
    Schema.Struct({
      repository: TrimmedNonEmptyString,
      alias: Schema.String,
      branch: Schema.String,
      headSha: Schema.String,
      dirty: Schema.Boolean,
      changed: Schema.Boolean,
      releases: Schema.Array(TrimmedNonEmptyString),
    }),
  ),
});
export type MeituanReleasePreview = typeof MeituanReleasePreview.Type;

export const MeituanReleaseStartInput = Schema.Struct({
  threadId: ThreadId,
  repairLimit: RepairLimit,
  repositories: Schema.Array(
    Schema.Struct({
      repository: TrimmedNonEmptyString,
      branch: TrimmedNonEmptyString,
      headSha: TrimmedNonEmptyString,
      source: Source,
      releases: Releases.check(Schema.isMinLength(1)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type MeituanReleaseStartInput = typeof MeituanReleaseStartInput.Type;
