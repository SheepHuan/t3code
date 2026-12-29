import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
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

export const MEITUAN_RELEASE_WINDOW = "meituan-release-window";

export function parseMeituanReleaseWindow(value: string) {
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d\d:\d\d)\s*(?:~|至|—|-)\s*(?:(\d{4}-\d{2}-\d{2})[ T])?(\d\d:\d\d)$/u.exec(
      value.trim(),
    );
  if (!match) return null;
  const start = `${match[1]} ${match[2]}`;
  const end = `${match[3] ?? match[1]} ${match[4]}`;
  for (const local of [start, end]) {
    const iso = local.replace(" ", "T");
    const date = DateTime.make(iso + "Z");
    if (Option.isNone(date) || DateTime.formatIso(date.value).slice(0, 16) !== iso) return null;
  }
  if (start >= end) return null;
  return { start, end, startMs: Date.parse(start.replace(" ", "T") + "+08:00") };
}
