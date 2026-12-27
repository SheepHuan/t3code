const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const NAMED_COLORS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  black: [0, 0, 0, 255],
  white: [255, 255, 255, 255],
  red: [255, 0, 0, 255],
  green: [0, 128, 0, 255],
  blue: [0, 0, 255, 255],
  yellow: [255, 255, 0, 255],
  orange: [255, 165, 0, 255],
  gray: [128, 128, 128, 255],
  grey: [128, 128, 128, 255],
  transparent: [0, 0, 0, 0],
};

type Rgba = readonly [number, number, number, number];

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >>> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triplet >>> 12) & 0x3f]!;
    out += hasB1 ? BASE64_ALPHABET[(triplet >>> 6) & 0x3f]! : "=";
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f]! : "=";
  }
  return out;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    s1 = (s1 + bytes[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writeUInt32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeUInt32BE(chunk, 0, data.length);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  writeUInt32BE(chunk, 8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const rawOffset = y * (1 + rowBytes);
    raw[rawOffset] = 0;
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), rawOffset + 1);
  }

  const maxBlock = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock));
  const zlib = new Uint8Array(2 + blockCount * 5 + raw.length + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let zOffset = 2;
  let rawPos = 0;
  for (let block = 0; block < blockCount; block += 1) {
    const remaining = raw.length - rawPos;
    const len = Math.min(maxBlock, remaining);
    const isFinal = block === blockCount - 1;
    zlib[zOffset++] = isFinal ? 0x01 : 0x00;
    zlib[zOffset++] = len & 0xff;
    zlib[zOffset++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    zlib[zOffset++] = nlen & 0xff;
    zlib[zOffset++] = (nlen >>> 8) & 0xff;
    zlib.set(raw.subarray(rawPos, rawPos + len), zOffset);
    zOffset += len;
    rawPos += len;
  }
  writeUInt32BE(zlib, zOffset, adler32(raw));

  const ihdr = new Uint8Array(13);
  writeUInt32BE(ihdr, 0, width);
  writeUInt32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk("IDAT", zlib);
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let offset = 0;
  png.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.length;
  png.set(ihdrChunk, offset);
  offset += ihdrChunk.length;
  png.set(idatChunk, offset);
  offset += idatChunk.length;
  png.set(iendChunk, offset);
  return png;
}

function parseColor(raw: string | undefined, defaultColor: Rgba): Rgba | null {
  if (raw === undefined) return defaultColor;
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "none") return null;
  if (value === "currentcolor") return defaultColor;
  const named = NAMED_COLORS[value];
  if (named !== undefined) return named;
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return Number.isNaN(r + g + b) ? null : [r, g, b, 255];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255;
      return Number.isNaN(r + g + b + a) ? null : [r, g, b, a];
    }
    return null;
  }
  const rgbMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(value);
  if (rgbMatch !== null) {
    const r = Math.min(255, Math.max(0, Math.round(Number(rgbMatch[1]))));
    const g = Math.min(255, Math.max(0, Math.round(Number(rgbMatch[2]))));
    const b = Math.min(255, Math.max(0, Math.round(Number(rgbMatch[3]))));
    const a =
      rgbMatch[4] === undefined
        ? 255
        : Math.min(255, Math.max(0, Math.round(Number(rgbMatch[4]) * 255)));
    return [r, g, b, a];
  }
  return null;
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let match = attrRegex.exec(attrText); match !== null; match = attrRegex.exec(attrText)) {
    attrs[match[1]!.toLowerCase()] = match[2] ?? match[3] ?? "";
  }
  return attrs;
}

function parseNum(value: string | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function blendPixel(
  buffer: Uint8Array,
  size: number,
  px: number,
  py: number,
  color: Rgba,
  coverage = 1,
): void {
  if (px < 0 || py < 0 || px >= size || py >= size || coverage <= 0) return;
  const srcA = (color[3] / 255) * Math.min(1, coverage);
  if (srcA <= 0) return;
  const idx = (py * size + px) * 4;
  const dstA = (buffer[idx + 3] ?? 0) / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buffer[idx] = Math.round((color[0] * srcA + (buffer[idx] ?? 0) * dstA * (1 - srcA)) / outA);
  buffer[idx + 1] = Math.round(
    (color[1] * srcA + (buffer[idx + 1] ?? 0) * dstA * (1 - srcA)) / outA,
  );
  buffer[idx + 2] = Math.round(
    (color[2] * srcA + (buffer[idx + 2] ?? 0) * dstA * (1 - srcA)) / outA,
  );
  buffer[idx + 3] = Math.round(outA * 255);
}

function fillPolygon(
  buffer: Uint8Array,
  size: number,
  points: ReadonlyArray<readonly [number, number]>,
  color: Rgba,
): void {
  if (points.length < 3) return;
  let minY = size;
  let maxY = -1;
  for (const [, y] of points) {
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(size - 1, Math.ceil(maxY));
  const intersections: Array<number> = [];
  for (let py = yStart; py <= yEnd; py += 1) {
    const sy = py + 0.5;
    intersections.length = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
      const [x1, y1] = points[j]!;
      const [x2, y2] = points[i]!;
      if ((y1 <= sy && y2 > sy) || (y2 <= sy && y1 > sy)) {
        intersections.push(x1 + ((sy - y1) / (y2 - y1)) * (x2 - x1));
      }
    }
    intersections.sort((a, b) => a - b);
    for (let k = 0; k + 1 < intersections.length; k += 2) {
      const xStart = Math.max(0, Math.floor(intersections[k]!));
      const xEnd = Math.min(size - 1, Math.ceil(intersections[k + 1]!) - 1);
      for (let px = xStart; px <= xEnd; px += 1) {
        blendPixel(buffer, size, px, py, color);
      }
    }
  }
}

function parsePathSubpaths(
  d: string,
  toPxX: (x: number) => number,
  toPxY: (y: number) => number,
): Array<Array<readonly [number, number]>> {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g);
  if (tokens === null) return [];
  const subpaths: Array<Array<readonly [number, number]>> = [];
  let current: Array<readonly [number, number]> = [];
  let idx = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const nextNum = (): number => {
    const parsed = Number.parseFloat(tokens[idx++] ?? "0");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const pushPt = (x: number, y: number) => {
    current.push([toPxX(x), toPxY(y)]);
  };

  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (/^[a-zA-Z]$/.test(token)) {
      cmd = token;
      idx += 1;
      if (cmd === "Z" || cmd === "z") {
        if (current.length >= 3) subpaths.push(current);
        current = [];
        cx = sx;
        cy = sy;
      }
      continue;
    }
    if (cmd === "M" || cmd === "m") {
      const x = nextNum();
      const y = nextNum();
      cx = cmd === "m" ? cx + x : x;
      cy = cmd === "m" ? cy + y : y;
      sx = cx;
      sy = cy;
      if (current.length >= 3) subpaths.push(current);
      current = [];
      pushPt(cx, cy);
      cmd = cmd === "m" ? "l" : "L";
    } else if (cmd === "L" || cmd === "l") {
      const x = nextNum();
      const y = nextNum();
      cx = cmd === "l" ? cx + x : x;
      cy = cmd === "l" ? cy + y : y;
      pushPt(cx, cy);
    } else if (cmd === "H" || cmd === "h") {
      const x = nextNum();
      cx = cmd === "h" ? cx + x : x;
      pushPt(cx, cy);
    } else if (cmd === "V" || cmd === "v") {
      const y = nextNum();
      cy = cmd === "v" ? cy + y : y;
      pushPt(cx, cy);
    } else if (cmd === "Q" || cmd === "q") {
      const x1 = nextNum();
      const y1 = nextNum();
      const x = nextNum();
      const y = nextNum();
      const ax1 = cmd === "q" ? cx + x1 : x1;
      const ay1 = cmd === "q" ? cy + y1 : y1;
      const ax = cmd === "q" ? cx + x : x;
      const ay = cmd === "q" ? cy + y : y;
      for (let step = 1; step <= 6; step += 1) {
        const t = step / 6;
        const mt = 1 - t;
        pushPt(
          mt * mt * cx + 2 * mt * t * ax1 + t * t * ax,
          mt * mt * cy + 2 * mt * t * ay1 + t * t * ay,
        );
      }
      cx = ax;
      cy = ay;
    } else if (cmd === "C" || cmd === "c") {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x = nextNum();
      const y = nextNum();
      const ax1 = cmd === "c" ? cx + x1 : x1;
      const ay1 = cmd === "c" ? cy + y1 : y1;
      const ax2 = cmd === "c" ? cx + x2 : x2;
      const ay2 = cmd === "c" ? cy + y2 : y2;
      const ax = cmd === "c" ? cx + x : x;
      const ay = cmd === "c" ? cy + y : y;
      for (let step = 1; step <= 6; step += 1) {
        const t = step / 6;
        const mt = 1 - t;
        pushPt(
          mt ** 3 * cx + 3 * mt * mt * t * ax1 + 3 * mt * t * t * ax2 + t ** 3 * ax,
          mt ** 3 * cy + 3 * mt * mt * t * ay1 + 3 * mt * t * t * ay2 + t ** 3 * ay,
        );
      }
      cx = ax;
      cy = ay;
    } else {
      idx += 1;
    }
  }
  if (current.length >= 3) subpaths.push(current);
  return subpaths;
}

/**
 * Rasterizes a static custom Bot pet SVG (`<rect>`, `<circle>`, `<ellipse>`, `<polygon>`, `<path>`)
 * into a crisp square PNG data URI (`data:image/png;base64,...`) so iOS native UIKit tab bars and
 * toolbars can render custom SVG pets identically to WebP custom pets with zero native dependencies.
 */
export function rasterizeStaticSvgToPngDataUri(
  svgText: string,
  size = 72,
  defaultColorHex = "#111827",
): string | null {
  const svgOpenMatch = /<svg\b([^>]*)>/i.exec(svgText);
  if (svgOpenMatch === null) return null;
  const svgAttrs = parseAttributes(svgOpenMatch[1] ?? "");

  let vx = 0;
  let vy = 0;
  let vw = parseNum(svgAttrs.width, 24);
  let vh = parseNum(svgAttrs.height, 24);
  if (svgAttrs.viewbox !== undefined) {
    const parts = svgAttrs.viewbox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      parts[2]! > 0 &&
      parts[3]! > 0
    ) {
      [vx, vy, vw, vh] = parts as [number, number, number, number];
    }
  }
  if (vw <= 0 || vh <= 0) return null;

  const scale = Math.min(size / vw, size / vh);
  const offsetX = (size - vw * scale) / 2 - vx * scale;
  const offsetY = (size - vh * scale) / 2 - vy * scale;
  const toPxX = (x: number) => x * scale + offsetX;
  const toPxY = (y: number) => y * scale + offsetY;

  const fallbackRgba = parseColor(defaultColorHex, [17, 24, 39, 255]) ?? [17, 24, 39, 255];
  const rootFill = parseColor(svgAttrs.fill, fallbackRgba);
  const buffer = new Uint8Array(size * size * 4);
  const fillStack: Array<Rgba | null> = [rootFill];
  const opacityStack: Array<number> = [parseNum(svgAttrs.opacity, 1)];

  const tagRegex = /<(\/?)(g|rect|circle|ellipse|polygon|path)\b([^>]*?)(\/?)>/gi;
  for (let match = tagRegex.exec(svgText); match !== null; match = tagRegex.exec(svgText)) {
    const isClosing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    const selfClosing = match[4] === "/";
    if (tag === "g") {
      if (isClosing) {
        if (fillStack.length > 1) fillStack.pop();
        if (opacityStack.length > 1) opacityStack.pop();
      } else if (!selfClosing) {
        const attrs = parseAttributes(match[3] ?? "");
        const inheritedFill = fillStack[fillStack.length - 1] ?? fallbackRgba;
        fillStack.push(
          attrs.fill !== undefined ? parseColor(attrs.fill, fallbackRgba) : inheritedFill,
        );
        const inheritedOpacity = opacityStack[opacityStack.length - 1] ?? 1;
        opacityStack.push(inheritedOpacity * Math.min(1, Math.max(0, parseNum(attrs.opacity, 1))));
      }
      continue;
    }
    if (isClosing) continue;

    const attrs = parseAttributes(match[3] ?? "");
    const inheritedFill = fillStack[fillStack.length - 1] ?? fallbackRgba;
    const baseFill =
      attrs.fill !== undefined ? parseColor(attrs.fill, fallbackRgba) : inheritedFill;
    if (baseFill === null) continue;
    const groupOpacity = opacityStack[opacityStack.length - 1] ?? 1;
    const elemOpacity =
      groupOpacity *
      Math.min(1, Math.max(0, parseNum(attrs.opacity, 1))) *
      Math.min(1, Math.max(0, parseNum(attrs["fill-opacity"], 1)));
    const color: Rgba = [
      baseFill[0],
      baseFill[1],
      baseFill[2],
      Math.round(baseFill[3] * elemOpacity),
    ];
    if (color[3] <= 0) continue;

    if (tag === "rect") {
      const x = parseNum(attrs.x, 0);
      const y = parseNum(attrs.y, 0);
      const w = parseNum(attrs.width, 0);
      const h = parseNum(attrs.height, 0);
      if (w <= 0 || h <= 0) continue;
      const rx = Math.min(w / 2, Math.max(0, parseNum(attrs.rx ?? attrs.ry, 0))) * scale;
      const ry = Math.min(h / 2, Math.max(0, parseNum(attrs.ry ?? attrs.rx, 0))) * scale;
      const x0 = toPxX(x);
      const y0 = toPxY(y);
      const x1 = toPxX(x + w);
      const y1 = toPxY(y + h);
      const pxStart = Math.max(0, Math.floor(x0));
      const pxEnd = Math.min(size - 1, Math.ceil(x1) - 1);
      const pyStart = Math.max(0, Math.floor(y0));
      const pyEnd = Math.min(size - 1, Math.ceil(y1) - 1);
      for (let py = pyStart; py <= pyEnd; py += 1) {
        const cy = py + 0.5;
        for (let px = pxStart; px <= pxEnd; px += 1) {
          const cx = px + 0.5;
          if (rx > 0 && ry > 0) {
            const dx = Math.max(x0 + rx - cx, cx - (x1 - rx), 0);
            const dy = Math.max(y0 + ry - cy, cy - (y1 - ry), 0);
            if (dx > 0 && dy > 0 && (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) > 1) continue;
          }
          blendPixel(buffer, size, px, py, color);
        }
      }
    } else if (tag === "circle" || tag === "ellipse") {
      const cx = toPxX(parseNum(attrs.cx, 0));
      const cy = toPxY(parseNum(attrs.cy, 0));
      const rx = (tag === "circle" ? parseNum(attrs.r, 0) : parseNum(attrs.rx, 0)) * scale;
      const ry = (tag === "circle" ? parseNum(attrs.r, 0) : parseNum(attrs.ry, 0)) * scale;
      if (rx <= 0 || ry <= 0) continue;
      const pxStart = Math.max(0, Math.floor(cx - rx - 1));
      const pxEnd = Math.min(size - 1, Math.ceil(cx + rx + 1));
      const pyStart = Math.max(0, Math.floor(cy - ry - 1));
      const pyEnd = Math.min(size - 1, Math.ceil(cy + ry + 1));
      for (let py = pyStart; py <= pyEnd; py += 1) {
        const dy = (py + 0.5 - cy) / ry;
        for (let px = pxStart; px <= pxEnd; px += 1) {
          const dx = (px + 0.5 - cx) / rx;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist <= 1) {
            blendPixel(buffer, size, px, py, color);
          } else {
            const edgePx = (dist - 1) * Math.min(rx, ry);
            if (edgePx < 0.75) {
              blendPixel(buffer, size, px, py, color, 1 - edgePx / 0.75);
            }
          }
        }
      }
    } else if (tag === "polygon" && attrs.points !== undefined) {
      const coords = attrs.points
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((n) => Number.isFinite(n));
      const pts: Array<readonly [number, number]> = [];
      for (let i = 0; i + 1 < coords.length; i += 2) {
        pts.push([toPxX(coords[i]!), toPxY(coords[i + 1]!)]);
      }
      fillPolygon(buffer, size, pts, color);
    } else if (tag === "path" && attrs.d !== undefined) {
      for (const subpath of parsePathSubpaths(attrs.d, toPxX, toPxY)) {
        fillPolygon(buffer, size, subpath, color);
      }
    }
  }

  let hasOpaquePixel = false;
  for (let i = 3; i < buffer.length; i += 4) {
    if (buffer[i]! > 0) {
      hasOpaquePixel = true;
      break;
    }
  }
  if (!hasOpaquePixel) return null;

  return `data:image/png;base64,${encodeBase64(encodeRgbaToPng(buffer, size, size))}`;
}
