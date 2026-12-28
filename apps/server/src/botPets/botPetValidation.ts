// oxlint-disable effecttsgo/node-builtin-import -- synchronous SHA-256 hashing keeps pack validation pure and usable from both server services and CLI.
import * as NodeCrypto from "node:crypto";

import {
  BOT_PET_MAX_FRAME_BYTES,
  BOT_PET_MAX_PACK_BYTES,
  BOT_PET_MAX_SPRITESHEET_BYTES,
  BOT_PET_PACK_STATES,
  BOT_PET_SPRITESHEET_MAX_HEIGHT,
  BOT_PET_SPRITESHEET_MAX_WIDTH,
  BotPetDigest,
  BotPetError,
  detectCodexSpriteSheetGrid,
  type BotPetPackFormat,
  type BotPetPackFrames,
  type BotPetPackState,
  type BotPetSpriteSheetLayout,
  NonNegativeInt,
} from "@t3tools/contracts";

export type BotPetBlobKey = BotPetPackState | "sheet";

const MAX_WEBP_DIMENSION = 256;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const FORBIDDEN_SVG_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> =
  [
    { pattern: /<\s*script\b/i, reason: "SVG custom pets must not contain <script> elements." },
    {
      pattern: /<\s*foreignobject\b/i,
      reason: "SVG custom pets must not contain <foreignObject> elements.",
    },
    {
      pattern: /<\s*(?:iframe|object|embed|audio|video|image)\b/i,
      reason: "SVG custom pets must not embed external media or HTML elements.",
    },
    {
      pattern: /<\s*style\b/i,
      reason: "SVG custom pets must not contain <style> elements.",
    },
    {
      pattern: /\bstyle\s*=/i,
      reason: "SVG custom pets must not contain inline style attributes.",
    },
    {
      pattern: /<\/?\s*[a-zA-Z_][\w.-]*:[a-zA-Z_]/,
      reason: "SVG custom pets must not use namespace-prefixed element tags.",
    },
    {
      pattern: /&(?!(?:amp|lt|gt|quot|apos);)/i,
      reason: "SVG custom pets must not use custom XML entities or numeric character references.",
    },
    {
      pattern: /<\s*(?:animate|animatemotion|animatetransform|set)\b/i,
      reason: "SVG custom pets must be static (no SMIL animations).",
    },
    {
      pattern: /@keyframes\b|animation(?:-name)?\s*:/i,
      reason: "SVG custom pets must be static (no CSS animations).",
    },
    {
      pattern: /@import\b/i,
      reason: "SVG custom pets must not import external stylesheets.",
    },
    {
      pattern: /\son[a-z]+\s*=/i,
      reason: "SVG custom pets must not contain inline event handlers.",
    },
    {
      pattern: /(?:javascript|vbscript)\s*:/i,
      reason: "SVG custom pets must not contain script URIs.",
    },
    {
      pattern: /(?:href|xlink:href|src)\s*=\s*["']\s*(?:https?:|\/\/|data:)/i,
      reason: "SVG custom pets must not reference external or data URIs.",
    },
    {
      pattern: /url\s*\(\s*["']?\s*(?:https?:|\/\/|data:)/i,
      reason: "SVG custom pets must not load external or data URLs in CSS.",
    },
  ];

export interface ValidatedBotPetFrames {
  readonly digest: BotPetDigest;
  readonly states: ReadonlyArray<BotPetPackState>;
  readonly sizeBytes: typeof NonNegativeInt.Type;
  readonly canonicalFrames: BotPetPackFrames;
  readonly decodedFrames: ReadonlyMap<BotPetBlobKey, Uint8Array>;
  readonly spriteLayout?: BotPetSpriteSheetLayout | undefined;
}

function decodeStrictBase64(value: string, label: string): Uint8Array {
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${label}" is not valid base64 data.`,
    });
  }
  const buffer = Buffer.from(compact, "base64");
  if (buffer.byteLength === 0) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${label}" is empty.`,
    });
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let index = 0; index < length; index += 1) {
    out += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return out;
}

function validateWebpFrame(
  bytes: Uint8Array,
  label: string,
  maxWidth: number = MAX_WEBP_DIMENSION,
  maxHeight: number = MAX_WEBP_DIMENSION,
): { readonly width: number; readonly height: number } {
  if (bytes.byteLength < 16 || asciiAt(bytes, 0, 4) !== "RIFF" || asciiAt(bytes, 8, 4) !== "WEBP") {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${label}" is not a valid WebP image.`,
    });
  }

  let offset = 12;
  let width: number | null = null;
  let height: number | null = null;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = asciiAt(bytes, offset, 4);
    const chunkSize = readUInt32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    if (dataOffset + chunkSize > bytes.byteLength) {
      throw new BotPetError({
        reason: "invalid",
        message: `Frame "${label}" contains a truncated WebP chunk.`,
      });
    }

    if (chunkId === "ANIM" || chunkId === "ANMF") {
      throw new BotPetError({
        reason: "invalid",
        message: `Frame "${label}" must be a static WebP image (animated WebP is not allowed).`,
      });
    }

    if (chunkId === "VP8X" && chunkSize >= 10) {
      const flags = bytes[dataOffset]!;
      if ((flags & 0x02) !== 0) {
        throw new BotPetError({
          reason: "invalid",
          message: `Frame "${label}" must be a static WebP image (animated WebP is not allowed).`,
        });
      }
      width = readUInt24LE(bytes, dataOffset + 4) + 1;
      height = readUInt24LE(bytes, dataOffset + 7) + 1;
    } else if (chunkId === "VP8 " && chunkSize >= 10 && width === null) {
      if (
        bytes[dataOffset + 3] === 0x9d &&
        bytes[dataOffset + 4] === 0x01 &&
        bytes[dataOffset + 5] === 0x2a
      ) {
        width = (bytes[dataOffset + 6]! | (bytes[dataOffset + 7]! << 8)) & 0x3fff;
        height = (bytes[dataOffset + 8]! | (bytes[dataOffset + 9]! << 8)) & 0x3fff;
      }
    } else if (chunkId === "VP8L" && chunkSize >= 5 && width === null) {
      if (bytes[dataOffset] === 0x2f) {
        const b0 = bytes[dataOffset + 1]!;
        const b1 = bytes[dataOffset + 2]!;
        const b2 = bytes[dataOffset + 3]!;
        const b3 = bytes[dataOffset + 4]!;
        width = 1 + (((b1 & 0x3f) << 8) | b0);
        height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      }
    }

    offset = dataOffset + chunkSize + (chunkSize % 2);
  }

  if (width === null || height === null || width < 1 || height < 1) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${label}" has an unreadable WebP header.`,
    });
  }
  if (width > maxWidth || height > maxHeight) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${label}" dimensions (${width}x${height}) exceed the ${maxWidth}x${maxHeight} limit.`,
    });
  }
  return { width, height };
}

function validateAndNormalizeSvgFrame(bytes: Uint8Array, state: BotPetPackState): Uint8Array {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${state}" is not valid UTF-8 SVG text.`,
    });
  }
  if (!/^(?:<\?xml[^?>]*\?>\s*)?<svg\b/i.test(text) || !/<\/svg>\s*$/i.test(text)) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${state}" must be a standalone <svg> document.`,
    });
  }
  const body = text.replace(/^<\?xml[^?>]*\?>\s*/i, "");
  if (body.includes("<!") || body.includes("<?")) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${state}" SVG must not contain DTD declarations, CDATA, comments, or processing instructions.`,
    });
  }
  if (!/\bviewBox\s*=/i.test(body)) {
    throw new BotPetError({
      reason: "invalid",
      message: `Frame "${state}" SVG must declare a viewBox attribute.`,
    });
  }
  for (const rule of FORBIDDEN_SVG_PATTERNS) {
    if (rule.pattern.test(body)) {
      throw new BotPetError({
        reason: "invalid",
        message: `Frame "${state}": ${rule.reason}`,
      });
    }
  }
  return new TextEncoder().encode(text);
}

/**
 * Computes the canonical SHA-256 content digest for already-decoded custom Bot pet frames.
 * Used both at validation time and to verify on-disk blob integrity before serving or deduplicating.
 */
export function computeBotPetFramesDigest(
  format: BotPetPackFormat,
  decodedFrames: ReadonlyMap<BotPetBlobKey, Uint8Array>,
): BotPetDigest {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`t3-bot-pet-v1:${format}\n`);
  for (const state of BOT_PET_PACK_STATES) {
    const bytes = decodedFrames.get(state);
    if (bytes === undefined) continue;
    hash.update(`${state}:${Buffer.from(bytes).toString("base64")}\n`);
  }
  const sheetBytes = decodedFrames.get("sheet");
  if (sheetBytes !== undefined) {
    hash.update(`sheet:${Buffer.from(sheetBytes).toString("base64")}\n`);
  }
  return BotPetDigest.make(hash.digest("hex"));
}

/**
 * Validates all frames in a custom Bot pet pack and computes its canonical SHA-256 content digest.
 * Throws `BotPetError` on any safety, format, or size violation.
 */
export function validateBotPetPackFrames(
  format: BotPetPackFormat,
  frames: BotPetPackFrames,
): ValidatedBotPetFrames {
  if (format === "spritesheet") {
    for (const extraState of ["working", "attention", "stuck", "celebrate"] as const) {
      if (frames[extraState] !== undefined) {
        throw new BotPetError({
          reason: "invalid",
          message: `Spritesheet packs only accept "idle" and "sheet" frames (unexpected "${extraState}").`,
        });
      }
    }
    if (frames.sheet === undefined) {
      throw new BotPetError({
        reason: "invalid",
        message: 'Spritesheet pack must include a "sheet" WebP image.',
      });
    }
    const idleBytes = decodeStrictBase64(frames.idle, "idle");
    if (idleBytes.byteLength > BOT_PET_MAX_FRAME_BYTES) {
      throw new BotPetError({
        reason: "too_large",
        message: `Frame "idle" (${idleBytes.byteLength} bytes) exceeds the ${BOT_PET_MAX_FRAME_BYTES} byte limit.`,
      });
    }
    validateWebpFrame(idleBytes, "idle");

    const sheetBytes = decodeStrictBase64(frames.sheet, "sheet");
    if (sheetBytes.byteLength > BOT_PET_MAX_SPRITESHEET_BYTES) {
      throw new BotPetError({
        reason: "too_large",
        message: `Frame "sheet" (${sheetBytes.byteLength} bytes) exceeds the ${BOT_PET_MAX_SPRITESHEET_BYTES} byte limit.`,
      });
    }
    const { width, height } = validateWebpFrame(
      sheetBytes,
      "sheet",
      BOT_PET_SPRITESHEET_MAX_WIDTH,
      BOT_PET_SPRITESHEET_MAX_HEIGHT,
    );
    const spriteLayout = detectCodexSpriteSheetGrid(width, height);
    if (spriteLayout === null) {
      throw new BotPetError({
        reason: "invalid",
        message: `Sprite sheet dimensions (${width}x${height}) must match an 8×9 (v1) or 8×11 (v2) Codex pet grid.`,
      });
    }

    const totalBytes = idleBytes.byteLength + sheetBytes.byteLength;
    if (totalBytes > BOT_PET_MAX_PACK_BYTES) {
      throw new BotPetError({
        reason: "too_large",
        message: `Custom pet pack (${totalBytes} bytes) exceeds the ${BOT_PET_MAX_PACK_BYTES} byte limit.`,
      });
    }

    const decodedFrames = new Map<BotPetBlobKey, Uint8Array>([
      ["idle", idleBytes],
      ["sheet", sheetBytes],
    ]);
    const digest = computeBotPetFramesDigest(format, decodedFrames);
    const canonicalFrames: BotPetPackFrames = {
      idle: Buffer.from(idleBytes).toString("base64"),
      sheet: Buffer.from(sheetBytes).toString("base64"),
    };
    return {
      digest,
      states: [...BOT_PET_PACK_STATES],
      sizeBytes: NonNegativeInt.make(totalBytes),
      canonicalFrames,
      decodedFrames,
      spriteLayout,
    };
  }

  if (frames.sheet !== undefined) {
    throw new BotPetError({
      reason: "invalid",
      message: 'Frame "sheet" is only allowed when format is "spritesheet".',
    });
  }

  const decodedFrames = new Map<BotPetBlobKey, Uint8Array>();
  const states: Array<BotPetPackState> = [];
  const canonicalEntries: Array<[BotPetPackState, string]> = [];
  let totalBytes = 0;

  for (const state of BOT_PET_PACK_STATES) {
    const rawBase64 = frames[state];
    if (rawBase64 === undefined) continue;
    let bytes = decodeStrictBase64(rawBase64, state);
    if (bytes.byteLength > BOT_PET_MAX_FRAME_BYTES) {
      throw new BotPetError({
        reason: "too_large",
        message: `Frame "${state}" (${bytes.byteLength} bytes) exceeds the ${BOT_PET_MAX_FRAME_BYTES} byte limit.`,
      });
    }
    if (format === "webp") {
      validateWebpFrame(bytes, state);
    } else {
      bytes = validateAndNormalizeSvgFrame(bytes, state);
      if (bytes.byteLength > BOT_PET_MAX_FRAME_BYTES) {
        throw new BotPetError({
          reason: "too_large",
          message: `Frame "${state}" (${bytes.byteLength} bytes) exceeds the ${BOT_PET_MAX_FRAME_BYTES} byte limit.`,
        });
      }
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > BOT_PET_MAX_PACK_BYTES) {
      throw new BotPetError({
        reason: "too_large",
        message: `Custom pet pack (${totalBytes} bytes) exceeds the ${BOT_PET_MAX_PACK_BYTES} byte limit.`,
      });
    }
    decodedFrames.set(state, bytes);
    states.push(state);
    canonicalEntries.push([state, Buffer.from(bytes).toString("base64")]);
  }

  if (!decodedFrames.has("idle")) {
    throw new BotPetError({
      reason: "invalid",
      message: 'Custom pet pack must include an "idle" frame.',
    });
  }

  const digest = computeBotPetFramesDigest(format, decodedFrames);

  const canonicalMap = new Map(canonicalEntries);
  const canonicalFrames: BotPetPackFrames = {
    idle: canonicalMap.get("idle")!,
    ...(canonicalMap.has("working") ? { working: canonicalMap.get("working")! } : {}),
    ...(canonicalMap.has("attention") ? { attention: canonicalMap.get("attention")! } : {}),
    ...(canonicalMap.has("stuck") ? { stuck: canonicalMap.get("stuck")! } : {}),
    ...(canonicalMap.has("celebrate") ? { celebrate: canonicalMap.get("celebrate")! } : {}),
  };

  return {
    digest,
    states,
    sizeBytes: NonNegativeInt.make(totalBytes),
    canonicalFrames,
    decodedFrames,
  };
}
