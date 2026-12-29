import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const BOT_PET_STYLES = ["hakimi", "dewey", "pixel_cat"] as const;
export type BuiltInBotPetStyle = (typeof BOT_PET_STYLES)[number];
export const BuiltInBotPetStyle = Schema.Literals(BOT_PET_STYLES);
export const DEFAULT_BOT_PET_STYLE: BuiltInBotPetStyle = "hakimi";

const BOT_PET_CUSTOM_STYLE_PREFIX = "custom:" as const;

export const BOT_PET_PACK_STATES = ["idle", "working", "attention", "stuck", "celebrate"] as const;
export const BotPetPackState = Schema.Literals(BOT_PET_PACK_STATES);
export type BotPetPackState = typeof BotPetPackState.Type;

const BOT_PET_PACK_FORMATS = ["webp", "svg", "spritesheet"] as const;
export const BotPetPackFormat = Schema.Literals(BOT_PET_PACK_FORMATS);
export type BotPetPackFormat = typeof BotPetPackFormat.Type;

export const BOT_PET_MAX_PACK_BYTES = 512 * 1024;
export const BOT_PET_MAX_FRAME_BYTES = 160 * 1024;
export const BOT_PET_MAX_SPRITESHEET_BYTES = 480 * 1024;
export const BOT_PET_MAX_PACKS = 16;
export const BOT_PET_PACK_DIMENSION = 128;
export const BOT_PET_SPRITESHEET_COLS = 8;
const BOT_PET_SPRITESHEET_V1_ROWS = 9;
export const BOT_PET_SPRITESHEET_V2_ROWS = 11;
export const BOT_PET_SPRITESHEET_MAX_WIDTH = 2048;
export const BOT_PET_SPRITESHEET_MAX_HEIGHT = 2560;
export const BOT_PET_SPRITESHEET_CELL_ASPECT = 192 / 208;

export const BotPetSpriteSheetRows = Schema.Literals([
  BOT_PET_SPRITESHEET_V1_ROWS,
  BOT_PET_SPRITESHEET_V2_ROWS,
]);
export type BotPetSpriteSheetRows = typeof BotPetSpriteSheetRows.Type;

export const BotPetSpriteSheetLayout = Schema.Struct({
  cols: Schema.Literal(BOT_PET_SPRITESHEET_COLS),
  rows: BotPetSpriteSheetRows,
});
export type BotPetSpriteSheetLayout = typeof BotPetSpriteSheetLayout.Type;

export type BotPetSpriteSheetAnimation =
  | BotPetPackState
  | "waving"
  | "jumping"
  | "review"
  | "runningRight"
  | "runningLeft";

export interface BotPetSpriteSheetRowSpec {
  readonly row: number;
  readonly frameCount: number;
  readonly frameMs: number;
}

/**
 * Standard Codex work-pets v1/v2 row semantics (zero-indexed rows across 8 columns).
 * v1 has rows 0–8; v2 adds rows 9–10 for 16 clockwise cursor-tracking directions.
 */
export const BOT_PET_SPRITESHEET_ROWS: Readonly<
  Record<BotPetSpriteSheetAnimation, BotPetSpriteSheetRowSpec>
> = {
  idle: { row: 0, frameCount: 6, frameMs: 220 },
  runningRight: { row: 1, frameCount: 8, frameMs: 110 },
  runningLeft: { row: 2, frameCount: 8, frameMs: 110 },
  waving: { row: 3, frameCount: 4, frameMs: 140 },
  jumping: { row: 4, frameCount: 5, frameMs: 115 },
  stuck: { row: 5, frameCount: 8, frameMs: 160 },
  attention: { row: 6, frameCount: 6, frameMs: 170 },
  working: { row: 7, frameCount: 6, frameMs: 150 },
  review: { row: 8, frameCount: 6, frameMs: 160 },
  celebrate: { row: 4, frameCount: 5, frameMs: 125 },
};

/**
 * Detects whether an image's pixel dimensions match the 8-column Codex work-pets sprite sheet
 * grid (9 rows for v1, 11 rows for v2, with ~192:208 cell aspect ratio).
 */
export function detectCodexSpriteSheetGrid(
  width: number,
  height: number,
): BotPetSpriteSheetLayout | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < BOT_PET_SPRITESHEET_COLS * 32 ||
    height < BOT_PET_SPRITESHEET_V1_ROWS * 32 ||
    width > BOT_PET_SPRITESHEET_MAX_WIDTH ||
    height > BOT_PET_SPRITESHEET_MAX_HEIGHT
  ) {
    return null;
  }
  const cols = BOT_PET_SPRITESHEET_COLS;
  if (width % cols !== 0) return null;
  const cellWidth = width / cols;
  for (const rows of [BOT_PET_SPRITESHEET_V2_ROWS, BOT_PET_SPRITESHEET_V1_ROWS] as const) {
    if (height % rows !== 0) continue;
    const cellHeight = height / rows;
    const aspect = cellWidth / cellHeight;
    if (Math.abs(aspect - BOT_PET_SPRITESHEET_CELL_ASPECT) <= 0.08) {
      return { cols, rows };
    }
  }
  return null;
}

/**
 * Maps a pointer offset `(dx, dy)` in screen coordinates (origin at pet center, `+y` downward)
 * to a v2 look-direction cell on rows 9–10 (`0°` = straight up, increasing clockwise in 22.5° steps).
 */
export function resolveSpriteSheetLookCell(
  dx: number,
  dy: number,
  rows: BotPetSpriteSheetRows,
): { readonly row: 9 | 10; readonly col: number } | null {
  if (rows < BOT_PET_SPRITESHEET_V2_ROWS) return null;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (dx * dx + dy * dy < 1) return null;
  const angleRad = Math.atan2(dx, -dy);
  const normalized = (((angleRad / (Math.PI * 2)) % 1) + 1) % 1;
  const sector = Math.round(normalized * 16) % 16;
  return {
    row: sector < 8 ? 9 : 10,
    col: sector % 8,
  };
}
/** Rejects wildly future timestamps (e.g. year 2099) that would permanently poison LWW ordering. */
const BOT_PET_MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseBotPetTimestampMs(value: string): number | null {
  if (!ISO_8601_TIMESTAMP_PATTERN.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function validateBotPetTimestampMs(
  value: string,
  nowMs: number,
  maxFutureSkewMs: number = BOT_PET_MAX_FUTURE_SKEW_MS,
): number | null {
  const parsed = parseBotPetTimestampMs(value);
  if (parsed === null) return null;
  if (parsed > nowMs + maxFutureSkewMs) return null;
  return parsed;
}

const CUSTOM_BOT_PET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BOT_PET_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
// Keep "hakimi" unreserved so pre-existing custom:hakimi catalogs and settings stay decodable.
const RESERVED_CUSTOM_BOT_PET_IDS: ReadonlySet<string> = new Set([
  "dewey",
  "pixel_cat",
  "pixel-cat",
  "follow",
  "default",
  "icon",
]);

export function isValidCustomBotPetId(value: string): boolean {
  return CUSTOM_BOT_PET_ID_PATTERN.test(value) && !RESERVED_CUSTOM_BOT_PET_IDS.has(value);
}

export const CustomBotPetId = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    isValidCustomBotPetId(value)
      ? true
      : "Custom pet id must use lowercase letters, digits, and hyphens (1–48 chars) and cannot use a reserved name.",
  ),
).pipe(Schema.brand("CustomBotPetId"));
export type CustomBotPetId = typeof CustomBotPetId.Type;

export type CustomBotPetStyleRef = `${typeof BOT_PET_CUSTOM_STYLE_PREFIX}${CustomBotPetId}`;

export const CustomBotPetStyleRef = Schema.String.check(
  Schema.makeFilter((value): value is CustomBotPetStyleRef => {
    if (!value.startsWith(BOT_PET_CUSTOM_STYLE_PREFIX)) return false;
    return isValidCustomBotPetId(value.slice(BOT_PET_CUSTOM_STYLE_PREFIX.length));
  }),
);

export const BotPetStyle = Schema.Union([BuiltInBotPetStyle, CustomBotPetStyleRef]);
export type BotPetStyle = typeof BotPetStyle.Type;

function isBuiltInBotPetStyle(value: string): value is BuiltInBotPetStyle {
  return value === "hakimi" || value === "dewey" || value === "pixel_cat";
}

export function customBotPetStyle(id: CustomBotPetId): CustomBotPetStyleRef {
  return `${BOT_PET_CUSTOM_STYLE_PREFIX}${id}`;
}

export function parseCustomBotPetId(style: string | null | undefined): CustomBotPetId | null {
  if (typeof style !== "string" || !style.startsWith(BOT_PET_CUSTOM_STYLE_PREFIX)) return null;
  const raw = style.slice(BOT_PET_CUSTOM_STYLE_PREFIX.length);
  return isValidCustomBotPetId(raw) ? CustomBotPetId.make(raw) : null;
}

export function isBotPetStyle(value: unknown): value is BotPetStyle {
  if (typeof value !== "string") return false;
  return isBuiltInBotPetStyle(value) || parseCustomBotPetId(value) !== null;
}

/**
 * Resolves the effective Bot pet style for a given surface/environment:
 * explicit prop -> client per-environment override -> client global override -> environment default -> Hakimi.
 */
export function resolveEffectiveBotPetStyle(input: {
  readonly explicitStyle?: BotPetStyle | null | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly envOverrides?: Readonly<Record<string, BotPetStyle>> | null | undefined;
  readonly globalOverride?: BotPetStyle | null | undefined;
  readonly envDefault?: BotPetStyle | null | undefined;
}): BotPetStyle {
  if (input.explicitStyle != null) return input.explicitStyle;
  if (input.environmentId != null && input.envOverrides != null) {
    const perEnv = input.envOverrides[input.environmentId];
    if (perEnv !== undefined) return perEnv;
  }
  if (input.globalOverride != null) return input.globalOverride;
  if (input.envDefault != null) return input.envDefault;
  return DEFAULT_BOT_PET_STYLE;
}

export const BotPetName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A pet name must be a single line of text." : true,
  ),
);
export type BotPetName = typeof BotPetName.Type;

export const BotPetDigest = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    BOT_PET_DIGEST_PATTERN.test(value)
      ? true
      : "A pet pack digest must be a 64-character lowercase SHA-256 hex string.",
  ),
).pipe(Schema.brand("BotPetDigest"));
export type BotPetDigest = typeof BotPetDigest.Type;

export const BotPetPackManifest = Schema.Struct({
  id: CustomBotPetId,
  name: BotPetName,
  format: BotPetPackFormat,
  digest: BotPetDigest,
  states: Schema.Array(BotPetPackState),
  sizeBytes: NonNegativeInt,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
  updatedByEnvironmentId: Schema.optionalKey(EnvironmentId),
  spriteLayout: Schema.optionalKey(BotPetSpriteSheetLayout),
});
export type BotPetPackManifest = typeof BotPetPackManifest.Type;

export const BotPetPackFrames = Schema.Struct({
  idle: TrimmedNonEmptyString,
  working: Schema.optionalKey(TrimmedNonEmptyString),
  attention: Schema.optionalKey(TrimmedNonEmptyString),
  stuck: Schema.optionalKey(TrimmedNonEmptyString),
  celebrate: Schema.optionalKey(TrimmedNonEmptyString),
  sheet: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotPetPackFrames = typeof BotPetPackFrames.Type;

export const BotPetPackData = Schema.Struct({
  manifest: BotPetPackManifest,
  frames: BotPetPackFrames,
});
export type BotPetPackData = typeof BotPetPackData.Type;

export const BotPetCatalogSnapshot = Schema.Struct({
  packs: Schema.Array(BotPetPackManifest),
});
export type BotPetCatalogSnapshot = typeof BotPetCatalogSnapshot.Type;

export const BotPetPackRef = Schema.Struct({
  id: CustomBotPetId,
  digest: BotPetDigest,
});
export type BotPetPackRef = typeof BotPetPackRef.Type;

export const BotPetSyncPayload = Schema.Struct({
  manifests: Schema.Array(BotPetPackManifest),
  packs: Schema.optionalKey(Schema.Array(BotPetPackData)),
});
export type BotPetSyncPayload = typeof BotPetSyncPayload.Type;

export const BotPetSyncResult = Schema.Struct({
  changed: Schema.Array(BotPetPackManifest),
  snapshot: BotPetCatalogSnapshot,
  missingPacks: Schema.Array(BotPetPackRef),
});
export type BotPetSyncResult = typeof BotPetSyncResult.Type;

export const BotPetUpsertInput = Schema.Struct({
  id: CustomBotPetId,
  name: BotPetName,
  format: BotPetPackFormat,
  frames: BotPetPackFrames,
  updatedAt: Schema.optionalKey(IsoDateTime),
  /** Reject with `conflict` when an active custom pet with the same id already exists. */
  createOnly: Schema.optionalKey(Schema.Boolean),
  /** Optimistic concurrency guard: reject with `conflict` when the current updatedAt differs. */
  expectedUpdatedAt: Schema.optionalKey(IsoDateTime),
  /** Optimistic concurrency guard: reject with `conflict` when the current digest differs. */
  expectedDigest: Schema.optionalKey(BotPetDigest),
});
export type BotPetUpsertInput = typeof BotPetUpsertInput.Type;

export const BotPetDeleteInput = Schema.Struct({
  id: CustomBotPetId,
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type BotPetDeleteInput = typeof BotPetDeleteInput.Type;

export const BotPetGetPackInput = Schema.Struct({
  id: CustomBotPetId,
  digest: Schema.optionalKey(BotPetDigest),
});
export type BotPetGetPackInput = typeof BotPetGetPackInput.Type;

export const BotPetClientSyncApplyInput = Schema.Struct({
  payload: BotPetSyncPayload,
  sourceEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type BotPetClientSyncApplyInput = typeof BotPetClientSyncApplyInput.Type;

export class BotPetError extends Schema.TaggedError<BotPetError>()("BotPetError", {
  reason: Schema.Literals([
    "not_found",
    "invalid",
    "too_large",
    "limit_reached",
    "conflict",
    "storage",
  ]),
  message: Schema.String,
}) {}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return compareStrings(left, right);
}

/**
 * Deterministic LWW ordering for custom pet manifests:
 * newer `updatedAt` wins; ties break toward tombstones, then lexicographically on digest/name/origin.
 */
export function compareBotPetManifestVersion(
  left: BotPetPackManifest,
  right: BotPetPackManifest,
): number {
  const byUpdatedAt = compareIsoTimestamps(left.updatedAt, right.updatedAt);
  if (byUpdatedAt !== 0) return byUpdatedAt;
  const leftDeleted = left.deletedAt !== null ? 1 : 0;
  const rightDeleted = right.deletedAt !== null ? 1 : 0;
  if (leftDeleted !== rightDeleted) return leftDeleted - rightDeleted;
  const byDigest = compareStrings(left.digest, right.digest);
  if (byDigest !== 0) return byDigest;
  const byName = compareStrings(left.name, right.name);
  if (byName !== 0) return byName;
  return compareStrings(left.updatedByEnvironmentId ?? "", right.updatedByEnvironmentId ?? "");
}

function botPetManifestsEqual(left: BotPetPackManifest, right: BotPetPackManifest): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.format === right.format &&
    left.digest === right.digest &&
    left.sizeBytes === right.sizeBytes &&
    left.updatedAt === right.updatedAt &&
    left.deletedAt === right.deletedAt &&
    (left.updatedByEnvironmentId ?? null) === (right.updatedByEnvironmentId ?? null) &&
    (left.spriteLayout?.cols ?? null) === (right.spriteLayout?.cols ?? null) &&
    (left.spriteLayout?.rows ?? null) === (right.spriteLayout?.rows ?? null) &&
    left.states.length === right.states.length &&
    left.states.every((state, index) => state === right.states[index])
  );
}

export interface MergeBotPetManifestsResult {
  readonly merged: ReadonlyArray<BotPetPackManifest>;
  /** Manifests that are new or updated relative to `local` and immediately applicable. */
  readonly changed: ReadonlyArray<BotPetPackManifest>;
  /** Winning non-deleted remote manifests whose content digest is not yet available locally. */
  readonly missingFromLocal: ReadonlyArray<BotPetPackRef>;
}

/**
 * Merges remote custom pet manifests into the local catalog using deterministic LWW semantics
 * with content-hash deduplication: a winning remote manifest whose `digest` already exists in
 * `localAvailableDigests` updates metadata immediately with zero blob transfer.
 */
export function mergeBotPetManifests(
  local: ReadonlyArray<BotPetPackManifest>,
  remote: ReadonlyArray<BotPetPackManifest>,
  localAvailableDigests: ReadonlySet<string>,
): MergeBotPetManifestsResult {
  const byId = new Map<CustomBotPetId, BotPetPackManifest>();
  for (const item of local) {
    byId.set(item.id, item);
  }
  const changed: Array<BotPetPackManifest> = [];
  const missingFromLocal: Array<BotPetPackRef> = [];

  for (const candidate of remote) {
    const existing = byId.get(candidate.id);
    if (existing !== undefined && compareBotPetManifestVersion(candidate, existing) <= 0) {
      continue;
    }
    if (candidate.deletedAt === null && !localAvailableDigests.has(candidate.digest)) {
      missingFromLocal.push({ id: candidate.id, digest: candidate.digest });
      continue;
    }
    byId.set(candidate.id, candidate);
    if (existing === undefined || !botPetManifestsEqual(existing, candidate)) {
      changed.push(candidate);
    }
  }

  const merged = [...byId.values()].sort(
    (left, right) => compareStrings(left.name, right.name) || compareStrings(left.id, right.id),
  );
  return { merged, changed, missingFromLocal };
}
