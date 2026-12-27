// oxlint-disable effecttsgo/node-builtin-import -- offline photo decoding uses node:zlib for pure-Node PNG decompression and child_process/fs for optional host converters (sips/python3/ffmpeg).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import {
  BOT_PET_PACK_DIMENSION,
  BotPetError,
  type BotPetPackFormat,
  type BotPetPackFrames,
  type BotPetPackState,
} from "@t3tools/contracts";

export type PhotoToPetStyle = "pixel" | "sticker";

export interface GeneratedBotPetPack {
  readonly format: BotPetPackFormat;
  readonly frames: BotPetPackFrames;
}

interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_PHOTO_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_PNG_DIMENSION = 4096;
const MAX_PNG_PIXELS = MAX_PNG_DIMENSION * MAX_PNG_DIMENSION;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node PNG decoder supporting standard 8-bit non-interlaced PNGs (color types 0, 2, 3, 4, 6).
 * Keeps offline photo-to-pet generation working even when no external image tool is installed.
 */
export function decodePngBytes(bytes: Uint8Array): RgbaImage {
  if (bytes.byteLength < 33) {
    throw new BotPetError({ reason: "invalid", message: "Input file is too small to be a PNG." });
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new BotPetError({ reason: "invalid", message: "Input is not a valid PNG image." });
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Array<Uint8Array> = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "IHDR" && length >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (
    width < 1 ||
    height < 1 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS
  ) {
    throw new BotPetError({ reason: "invalid", message: "Unsupported PNG image dimensions." });
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new BotPetError({
      reason: "invalid",
      message: "Only 8-bit non-interlaced PNG images are decoded natively.",
    });
  }

  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
    throw new BotPetError({
      reason: "invalid",
      message: `Unsupported PNG color type ${colorType}.`,
    });
  }

  const stride = width * channels;
  const expectedLength = height * (stride + 1);
  const compressed = Buffer.concat(idatChunks);
  let inflated: Buffer;
  try {
    inflated = NodeZlib.inflateSync(compressed, { maxOutputLength: expectedLength + 1 });
  } catch {
    throw new BotPetError({
      reason: "invalid",
      message: "PNG image payload is corrupt or exceeds decompression limits.",
    });
  }
  if (inflated.byteLength < expectedLength) {
    throw new BotPetError({ reason: "invalid", message: "Truncated PNG image payload." });
  }

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = inflated[srcRow + x]!;
      const left = x >= channels ? raw[dstRow + x - channels]! : 0;
      const up = y > 0 ? raw[dstRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? raw[dstRow - stride + x - channels]! : 0;
      let recon: number;
      if (filter === 0) recon = value;
      else if (filter === 1) recon = (value + left) & 0xff;
      else if (filter === 2) recon = (value + up) & 0xff;
      else if (filter === 3) recon = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (value + paethPredictor(left, up, upLeft)) & 0xff;
      else {
        throw new BotPetError({ reason: "invalid", message: `Unsupported PNG filter ${filter}.` });
      }
      raw[dstRow + x] = recon;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const out = i * 4;
    if (colorType === 6) {
      rgba[out] = raw[out]!;
      rgba[out + 1] = raw[out + 1]!;
      rgba[out + 2] = raw[out + 2]!;
      rgba[out + 3] = raw[out + 3]!;
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[out] = raw[src]!;
      rgba[out + 1] = raw[src + 1]!;
      rgba[out + 2] = raw[src + 2]!;
      rgba[out + 3] = 255;
    } else if (colorType === 0) {
      const gray = raw[i]!;
      rgba[out] = gray;
      rgba[out + 1] = gray;
      rgba[out + 2] = gray;
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const gray = raw[src]!;
      rgba[out] = gray;
      rgba[out + 1] = gray;
      rgba[out + 2] = gray;
      rgba[out + 3] = raw[src + 1]!;
    } else if (colorType === 3) {
      const idx = raw[i]!;
      rgba[out] = palette?.[idx * 3] ?? 0;
      rgba[out + 1] = palette?.[idx * 3 + 1] ?? 0;
      rgba[out + 2] = palette?.[idx * 3 + 2] ?? 0;
      rgba[out + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return { width, height, data: rgba };
}

function runHelperCommand(command: string, args: ReadonlyArray<string>): boolean {
  const result = NodeChildProcess.spawnSync(command, args, {
    stdio: "ignore",
    timeout: 15_000,
  });
  return result.status === 0;
}

function convertPhotoToPngFile(
  inputPath: string,
  targetPngPath: string,
  platform: string,
): boolean {
  // Prefer macOS sips, then ffmpeg, then python3 PIL for broad JPEG/WebP/HEIC/PNG normalization.
  if (
    platform === "darwin" &&
    runHelperCommand("sips", [
      "-s",
      "format",
      "png",
      "-Z",
      "256",
      inputPath,
      "--out",
      targetPngPath,
    ])
  ) {
    return NodeFS.existsSync(targetPngPath);
  }
  if (
    runHelperCommand("ffmpeg", [
      "-y",
      "-i",
      inputPath,
      "-vf",
      "scale=256:256:force_original_aspect_ratio=decrease",
      "-frames:v",
      "1",
      targetPngPath,
    ])
  ) {
    return NodeFS.existsSync(targetPngPath);
  }
  const pyScript = [
    "import sys",
    "from PIL import Image, ImageOps",
    "img = ImageOps.exif_transpose(Image.open(sys.argv[1])).convert('RGBA')",
    "img.thumbnail((256, 256))",
    "img.save(sys.argv[2], format='PNG')",
  ].join("; ");
  if (runHelperCommand("python3", ["-c", pyScript, inputPath, targetPngPath])) {
    return NodeFS.existsSync(targetPngPath);
  }
  return false;
}

function loadPhotoAsRgba(inputPath: string, platform: string): RgbaImage {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bot-pet-"));
  try {
    const normalizedPng = NodePath.join(tempDir, "input.png");
    if (convertPhotoToPngFile(inputPath, normalizedPng, platform)) {
      const convertedStat = NodeFS.statSync(normalizedPng);
      if (convertedStat.size > MAX_PHOTO_INPUT_BYTES) {
        throw new BotPetError({
          reason: "too_large",
          message: `Converted PNG exceeds the ${MAX_PHOTO_INPUT_BYTES} byte limit.`,
        });
      }
      return decodePngBytes(NodeFS.readFileSync(normalizedPng));
    }
    const rawBytes = NodeFS.readFileSync(inputPath);
    const isPng =
      rawBytes.byteLength >= 8 && PNG_SIGNATURE.every((byte, idx) => rawBytes[idx] === byte);
    if (isPng) {
      return decodePngBytes(rawBytes);
    }
    throw new BotPetError({
      reason: "invalid",
      message:
        "Could not decode this image format natively. Supply a PNG file or install Pillow/ffmpeg for JPEG/WebP/HEIC conversion.",
    });
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

function colorDistance(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Flood-fills border-connected uniform background pixels to transparent so studio/solid photos
 * become clean sticker silhouettes while preserving interior regions.
 */
function cutOutBorderBackground(image: RgbaImage): RgbaImage {
  const { width, height } = image;
  const data = new Uint8Array(image.data);

  // If the photo already carries meaningful transparency, respect its existing alpha matte.
  let transparentCount = 0;
  for (let i = 0; i < width * height; i += 1) {
    if (data[i * 4 + 3]! < 240) transparentCount += 1;
  }
  if (transparentCount / (width * height) > 0.05) {
    return { width, height, data };
  }

  // Estimate border background color from the four corners and border midpoints.
  const samples: Array<[number, number, number]> = [];
  const addSample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    samples.push([data[idx]!, data[idx + 1]!, data[idx + 2]!]);
  };
  const stepX = Math.max(1, Math.floor(width / 8));
  const stepY = Math.max(1, Math.floor(height / 8));
  for (let x = 0; x < width; x += stepX) {
    addSample(x, 0);
    addSample(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    addSample(0, y);
    addSample(width - 1, y);
  }
  const rs = samples.map((s) => s[0]).sort((a, b) => a - b);
  const gs = samples.map((s) => s[1]).sort((a, b) => a - b);
  const bs = samples.map((s) => s[2]).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  const bgR = rs[mid] ?? 255;
  const bgG = gs[mid] ?? 255;
  const bgB = bs[mid] ?? 255;

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const tolerance = 54;

  const tryEnqueue = (x: number, y: number) => {
    const pos = y * width + x;
    if (visited[pos] === 1) return;
    const idx = pos * 4;
    if (colorDistance(data[idx]!, data[idx + 1]!, data[idx + 2]!, bgR, bgG, bgB) <= tolerance) {
      visited[pos] = 1;
      queue[tail++] = pos;
    }
  };

  for (let x = 0; x < width; x += 1) {
    tryEnqueue(x, 0);
    tryEnqueue(x, height - 1);
  }
  for (let y = 0; y < height; y += 1) {
    tryEnqueue(0, y);
    tryEnqueue(width - 1, y);
  }

  let removed = 0;
  while (head < tail) {
    const pos = queue[head++]!;
    removed += 1;
    const x = pos % width;
    const y = (pos - x) / width;
    if (x > 0) tryEnqueue(x - 1, y);
    if (x + 1 < width) tryEnqueue(x + 1, y);
    if (y > 0) tryEnqueue(x, y - 1);
    if (y + 1 < height) tryEnqueue(x, y + 1);
  }

  // Only apply cutout when it neither erases nearly everything nor removes almost nothing.
  const removedRatio = removed / (width * height);
  if (removedRatio >= 0.03 && removedRatio <= 0.92) {
    for (let pos = 0; pos < width * height; pos += 1) {
      if (visited[pos] === 1) {
        data[pos * 4 + 3] = 0;
      }
    }
  }
  return { width, height, data };
}

function cropAndDownsampleSquare(image: RgbaImage, targetSize: number): RgbaImage {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3]! >= 32) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    minX = 0;
    minY = 0;
    maxX = width - 1;
    maxY = height - 1;
  }

  const boxW = maxX - minX + 1;
  const boxH = maxY - minY + 1;
  const side = Math.max(boxW, boxH);
  const pad = Math.ceil(side * 0.08);
  const fullSide = side + pad * 2;
  const originX = minX - Math.floor((fullSide - boxW) / 2);
  const originY = minY - Math.floor((fullSide - boxH) / 2);

  const out = new Uint8Array(targetSize * targetSize * 4);
  for (let ty = 0; ty < targetSize; ty += 1) {
    const sy0 = Math.floor(originY + (ty * fullSide) / targetSize);
    const sy1 = Math.max(sy0 + 1, Math.floor(originY + ((ty + 1) * fullSide) / targetSize));
    for (let tx = 0; tx < targetSize; tx += 1) {
      const sx0 = Math.floor(originX + (tx * fullSide) / targetSize);
      const sx1 = Math.max(sx0 + 1, Math.floor(originX + ((tx + 1) * fullSide) / targetSize));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          count += 1;
          if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
          const idx = (sy * width + sx) * 4;
          const a = data[idx + 3]!;
          if (a === 0) continue;
          rSum += data[idx]! * a;
          gSum += data[idx + 1]! * a;
          bSum += data[idx + 2]! * a;
          aSum += a;
        }
      }
      const dst = (ty * targetSize + tx) * 4;
      if (count > 0 && aSum > 0) {
        const avgA = Math.round(aSum / count);
        out[dst] = Math.round(rSum / aSum);
        out[dst + 1] = Math.round(gSum / aSum);
        out[dst + 2] = Math.round(bSum / aSum);
        out[dst + 3] = avgA;
      }
    }
  }
  return { width: targetSize, height: targetSize, data: out };
}

function quantizeChannel(value: number): number {
  return Math.min(255, Math.round(value / 24) * 24);
}

function toHexColor(r: number, g: number, b: number): string {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `#${hex(quantizeChannel(r))}${hex(quantizeChannel(g))}${hex(quantizeChannel(b))}`;
}

function stateOverlaySvg(state: BotPetPackState): string {
  switch (state) {
    case "idle":
      return "";
    case "working":
      return [
        '<rect x="7" y="21" width="10" height="2" rx="1" fill="#0ea5e9"/>',
        '<circle cx="20.5" cy="4" r="2.1" fill="#0ea5e9" stroke="#ffffff" stroke-width="0.9"/>',
      ].join("");
    case "attention":
      return [
        '<rect x="19.2" y="1.6" width="2.4" height="5" rx="1.2" fill="#f59e0b"/>',
        '<circle cx="20.4" cy="8.4" r="1.25" fill="#f59e0b"/>',
      ].join("");
    case "stuck":
      return [
        '<circle cx="20.2" cy="4.2" r="2.6" fill="#ef4444" stroke="#ffffff" stroke-width="0.9"/>',
        '<path d="M 19.2 3.2 L 21.2 5.2 M 21.2 3.2 L 19.2 5.2" stroke="#ffffff" stroke-width="1.1" stroke-linecap="round"/>',
      ].join("");
    case "celebrate":
      return [
        '<path d="M 3.2 4.2 L 3.9 2.5 L 4.6 4.2 L 6.3 4.9 L 4.6 5.6 L 3.9 7.3 L 3.2 5.6 L 1.5 4.9 Z" fill="#22c55e"/>',
        '<circle cx="20.6" cy="4.2" r="1.5" fill="#22c55e"/>',
      ].join("");
  }
}

/**
 * Generates a crisp 5-state static SVG pixel-art custom pet pack from an RGBA image.
 * Merges horizontal pixel runs per row so each SVG stays compact (typically 2-6 KB).
 */
function buildPixelSvgPetPackFromRgba(source: RgbaImage): GeneratedBotPetPack {
  const cutout = cutOutBorderBackground(source);
  const gridSize = 20;
  const grid = cropAndDownsampleSquare(cutout, gridSize);
  const offset = 2; // centers 20x20 pixel sprite inside 24x24 viewBox

  const rects: Array<string> = [];
  for (let y = 0; y < gridSize; y += 1) {
    let x = 0;
    while (x < gridSize) {
      const idx = (y * gridSize + x) * 4;
      const alpha = grid.data[idx + 3]!;
      if (alpha < 96) {
        x += 1;
        continue;
      }
      const color = toHexColor(grid.data[idx]!, grid.data[idx + 1]!, grid.data[idx + 2]!);
      let run = 1;
      while (x + run < gridSize) {
        const nextIdx = (y * gridSize + x + run) * 4;
        if (grid.data[nextIdx + 3]! < 96) break;
        const nextColor = toHexColor(
          grid.data[nextIdx]!,
          grid.data[nextIdx + 1]!,
          grid.data[nextIdx + 2]!,
        );
        if (nextColor !== color) break;
        run += 1;
      }
      rects.push(
        `<rect x="${x + offset}" y="${y + offset}" width="${run}" height="1" fill="${color}"/>`,
      );
      x += run;
    }
  }

  const body = rects.join("");
  const makeStateBase64 = (state: BotPetPackState): string => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" shape-rendering="crispEdges"><g>${body}</g>${stateOverlaySvg(state)}</svg>`;
    return Buffer.from(svg, "utf8").toString("base64");
  };

  return {
    format: "svg",
    frames: {
      idle: makeStateBase64("idle"),
      working: makeStateBase64("working"),
      attention: makeStateBase64("attention"),
      stuck: makeStateBase64("stuck"),
      celebrate: makeStateBase64("celebrate"),
    },
  };
}

function tryBuildWebpStickerPackWithPython(inputPath: string): GeneratedBotPetPack | null {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bot-pet-webp-"));
  const pyCode = `
import json, os, sys
from collections import deque
from PIL import Image, ImageDraw, ImageOps

src_path, out_dir, dim = sys.argv[1], sys.argv[2], int(sys.argv[3])
img = ImageOps.exif_transpose(Image.open(src_path)).convert("RGBA")
img.thumbnail((256, 256), Image.Resampling.LANCZOS)
w, h = img.size
px = img.load()

transparent = sum(1 for y in range(h) for x in range(w) if px[x, y][3] < 240)
if transparent / max(1, w * h) <= 0.05:
    samples = []
    sx, sy = max(1, w // 8), max(1, h // 8)
    for x in range(0, w, sx):
        samples.append(px[x, 0][:3]); samples.append(px[x, h - 1][:3])
    for y in range(0, h, sy):
        samples.append(px[0, y][:3]); samples.append(px[w - 1, y][:3])
    bg = tuple(sorted(c[i] for c in samples)[len(samples)//2] for i in range(3))
    vis = [[False]*w for _ in range(h)]
    q = deque()
    tol = 54 * 54
    def push(x, y):
        if vis[y][x]: return
        r, g, b, _ = px[x, y]
        if (r-bg[0])**2 + (g-bg[1])**2 + (b-bg[2])**2 <= tol:
            vis[y][x] = True; q.append((x, y))
    for x in range(w): push(x, 0); push(x, h-1)
    for y in range(h): push(0, y); push(w-1, y)
    removed = 0
    while q:
        cx, cy = q.popleft()
        removed += 1
        if cx > 0: push(cx-1, cy)
        if cx + 1 < w: push(cx+1, cy)
        if cy > 0: push(cx, cy-1)
        if cy + 1 < h: push(cx, cy+1)
    ratio = removed / max(1, w * h)
    if 0.03 <= ratio <= 0.92:
        for y in range(h):
            for x in range(w):
                if vis[y][x]: px[x, y] = (0, 0, 0, 0)

bbox = img.getbbox() or (0, 0, w, h)
cropped = img.crop(bbox)
side = max(cropped.size)
pad = max(4, int(side * 0.1))
canvas = Image.new("RGBA", (side + pad * 2, side + pad * 2), (0, 0, 0, 0))
canvas.paste(cropped, ((canvas.width - cropped.width)//2, (canvas.height - cropped.height)//2), cropped)
base = canvas.resize((dim, dim), Image.Resampling.LANCZOS)

def save_state(state):
    frame = base.copy()
    draw = ImageDraw.Draw(frame)
    if state == "working":
        draw.rounded_rectangle([dim*0.28, dim*0.86, dim*0.72, dim*0.94], radius=5, fill=(14, 165, 233, 255))
        draw.ellipse([dim*0.76, dim*0.08, dim*0.93, dim*0.25], fill=(14, 165, 233, 255), outline=(255, 255, 255, 255), width=3)
    elif state == "attention":
        draw.rounded_rectangle([dim*0.78, dim*0.06, dim*0.91, dim*0.29], radius=6, fill=(245, 158, 11, 255))
        draw.ellipse([dim*0.78, dim*0.33, dim*0.91, dim*0.46], fill=(245, 158, 11, 255))
    elif state == "stuck":
        draw.ellipse([dim*0.72, dim*0.06, dim*0.95, dim*0.29], fill=(239, 68, 68, 255), outline=(255, 255, 255, 255), width=3)
    elif state == "celebrate":
        draw.ellipse([dim*0.07, dim*0.10, dim*0.22, dim*0.25], fill=(34, 197, 94, 255))
        draw.ellipse([dim*0.78, dim*0.08, dim*0.93, dim*0.23], fill=(34, 197, 94, 255))
    out_path = os.path.join(out_dir, f"{state}.webp")
    frame.save(out_path, format="WEBP", quality=86, method=6)

for st in ["idle", "working", "attention", "stuck", "celebrate"]:
    save_state(st)
`;
  try {
    if (
      !runHelperCommand("python3", [
        "-c",
        pyCode,
        inputPath,
        tempDir,
        String(BOT_PET_PACK_DIMENSION),
      ])
    ) {
      return null;
    }
    const readFrame = (state: BotPetPackState): string | null => {
      const p = NodePath.join(tempDir, `${state}.webp`);
      if (!NodeFS.existsSync(p)) return null;
      return NodeFS.readFileSync(p).toString("base64");
    };
    const idle = readFrame("idle");
    if (idle === null) return null;
    const working = readFrame("working");
    const attention = readFrame("attention");
    const stuck = readFrame("stuck");
    const celebrate = readFrame("celebrate");
    return {
      format: "webp",
      frames: {
        idle,
        ...(working !== null ? { working } : {}),
        ...(attention !== null ? { attention } : {}),
        ...(stuck !== null ? { stuck } : {}),
        ...(celebrate !== null ? { celebrate } : {}),
      },
    };
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Generates a 5-state custom Bot pet pack from a local photo path.
 * - `sticker`: builds 128x128 transparent static WebP frames via Pillow when available, falling back
 *   to crisp pixel-art SVG if no WebP encoder exists on the host.
 * - `pixel`: always produces a compact 5-state pure SVG pixel-art pack with zero external deps.
 */
export function generateBotPetPackFromPhotoFile(
  inputPath: string,
  style: PhotoToPetStyle = "sticker",
  platform = "linux",
): GeneratedBotPetPack {
  const resolvedInput = NodePath.resolve(inputPath);
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(resolvedInput);
  } catch {
    throw new BotPetError({
      reason: "not_found",
      message: `Photo file not found: ${inputPath}`,
    });
  }
  if (!stat.isFile()) {
    throw new BotPetError({
      reason: "invalid",
      message: `Photo path is not a regular file: ${inputPath}`,
    });
  }
  if (stat.size > MAX_PHOTO_INPUT_BYTES) {
    throw new BotPetError({
      reason: "too_large",
      message: `Photo file (${stat.size} bytes) exceeds the ${MAX_PHOTO_INPUT_BYTES} byte limit.`,
    });
  }
  if (style === "sticker") {
    const webpPack = tryBuildWebpStickerPackWithPython(resolvedInput);
    if (webpPack !== null) return webpPack;
  }
  const rgba = loadPhotoAsRgba(resolvedInput, platform);
  return buildPixelSvgPetPackFromRgba(rgba);
}
