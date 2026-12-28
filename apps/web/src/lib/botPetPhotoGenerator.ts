import { slugifyCustomBotPetId } from "@t3tools/client-runtime/state/botPets";
import {
  BOT_PET_MAX_FRAME_BYTES,
  BOT_PET_MAX_PACK_BYTES,
  BOT_PET_MAX_SPRITESHEET_BYTES,
  BOT_PET_PACK_DIMENSION,
  detectCodexSpriteSheetGrid,
  type BotPetPackFormat,
  type BotPetPackFrames,
  type BotPetPackState,
  type BotPetSpriteSheetLayout,
} from "@t3tools/contracts";

export { slugifyCustomBotPetId as slugifyBotPetId };

export type WebPetCreationMode = "sticker" | "pixel";

export interface GeneratedWebBotPetPack {
  readonly format: BotPetPackFormat;
  readonly frames: BotPetPackFrames;
  readonly previewDataUrls: Readonly<Record<BotPetPackState, string>>;
  readonly sheetPreviewUrl?: string | undefined;
  readonly spriteLayout?: BotPetSpriteSheetLayout | undefined;
  readonly totalBytes: number;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function utf8ToBase64(text: string): string {
  return uint8ToBase64(new TextEncoder().encode(text));
}

function decodeImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not decode the selected image file."));
    };
    img.src = url;
  });
}

function colorDistanceSq(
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
  return dr * dr + dg * dg + db * db;
}

function cutOutBackgroundInPlace(data: Uint8ClampedArray, width: number, height: number): void {
  let transparentCount = 0;
  for (let i = 0; i < width * height; i += 1) {
    if ((data[i * 4 + 3] ?? 255) < 240) transparentCount += 1;
  }
  if (transparentCount / Math.max(1, width * height) > 0.05) return;

  const samples: Array<[number, number, number]> = [];
  const addSample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    samples.push([data[idx] ?? 255, data[idx + 1] ?? 255, data[idx + 2] ?? 255]);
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
  const tolSq = 54 * 54;

  const tryEnqueue = (x: number, y: number) => {
    const pos = y * width + x;
    if (visited[pos] === 1) return;
    const idx = pos * 4;
    if (
      colorDistanceSq(data[idx] ?? 0, data[idx + 1] ?? 0, data[idx + 2] ?? 0, bgR, bgG, bgB) <=
      tolSq
    ) {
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

  const ratio = removed / Math.max(1, width * height);
  if (ratio >= 0.03 && ratio <= 0.92) {
    for (let pos = 0; pos < width * height; pos += 1) {
      if (visited[pos] === 1) data[pos * 4 + 3] = 0;
    }
  }
}

function cropSubjectToSquareCanvas(
  source: HTMLCanvasElement,
  targetSize: number,
): HTMLCanvasElement {
  const ctx = source.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable.");
  const { width, height } = source;
  const imgData = ctx.getImageData(0, 0, width, height);
  cutOutBackgroundInPlace(imgData.data, width, height);
  ctx.putImageData(imgData, 0, 0);

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((imgData.data[(y * width + x) * 4 + 3] ?? 0) >= 32) {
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
  const pad = Math.ceil(side * 0.1);
  const fullSide = side + pad * 2;

  const out = document.createElement("canvas");
  out.width = targetSize;
  out.height = targetSize;
  const outCtx = out.getContext("2d");
  if (!outCtx) throw new Error("2D canvas context unavailable.");
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = "high";

  const drawW = (boxW / fullSide) * targetSize;
  const drawH = (boxH / fullSide) * targetSize;
  const drawX = (targetSize - drawW) / 2;
  const drawY = (targetSize - drawH) / 2;
  outCtx.drawImage(source, minX, minY, boxW, boxH, drawX, drawY, drawW, drawH);
  return out;
}

function drawCanvasStateOverlay(
  ctx: CanvasRenderingContext2D,
  dim: number,
  state: BotPetPackState,
): void {
  if (state === "idle") return;
  ctx.save();
  if (state === "working") {
    ctx.fillStyle = "#0ea5e9";
    ctx.beginPath();
    ctx.roundRect(dim * 0.28, dim * 0.86, dim * 0.44, dim * 0.08, 4);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dim * 0.84, dim * 0.17, dim * 0.085, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
  } else if (state === "attention") {
    ctx.fillStyle = "#f59e0b";
    ctx.beginPath();
    ctx.roundRect(dim * 0.78, dim * 0.06, dim * 0.13, dim * 0.23, 6);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dim * 0.845, dim * 0.39, dim * 0.065, 0, Math.PI * 2);
    ctx.fill();
  } else if (state === "stuck") {
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.arc(dim * 0.83, dim * 0.18, dim * 0.11, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(dim * 0.79, dim * 0.14);
    ctx.lineTo(dim * 0.87, dim * 0.22);
    ctx.moveTo(dim * 0.87, dim * 0.14);
    ctx.lineTo(dim * 0.79, dim * 0.22);
    ctx.lineCap = "round";
    ctx.stroke();
  } else if (state === "celebrate") {
    ctx.fillStyle = "#22c55e";
    const cx = dim * 0.15;
    const cy = dim * 0.18;
    const rOuter = dim * 0.095;
    const rInner = dim * 0.035;
    ctx.beginPath();
    ctx.moveTo(cx, cy - rOuter);
    ctx.lineTo(cx + rInner, cy - rInner);
    ctx.lineTo(cx + rOuter, cy);
    ctx.lineTo(cx + rInner, cy + rInner);
    ctx.lineTo(cx, cy + rOuter);
    ctx.lineTo(cx - rInner, cy + rInner);
    ctx.lineTo(cx - rOuter, cy);
    ctx.lineTo(cx - rInner, cy - rInner);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dim * 0.85, dim * 0.16, dim * 0.065, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function quantizeHex(r: number, g: number, b: number): string {
  const q = (v: number) =>
    Math.min(255, Math.round(v / 24) * 24)
      .toString(16)
      .padStart(2, "0");
  return `#${q(r)}${q(g)}${q(b)}`;
}

function svgOverlayForState(state: BotPetPackState): string {
  switch (state) {
    case "idle":
      return "";
    case "working":
      return '<rect x="7" y="21" width="10" height="2" rx="1" fill="#0ea5e9"/><circle cx="20.5" cy="4" r="2.1" fill="#0ea5e9" stroke="#ffffff" stroke-width="0.9"/>';
    case "attention":
      return '<rect x="19.2" y="1.6" width="2.4" height="5" rx="1.2" fill="#f59e0b"/><circle cx="20.4" cy="8.4" r="1.25" fill="#f59e0b"/>';
    case "stuck":
      return '<circle cx="20.2" cy="4.2" r="2.6" fill="#ef4444" stroke="#ffffff" stroke-width="0.9"/><path d="M 19.2 3.2 L 21.2 5.2 M 21.2 3.2 L 19.2 5.2" stroke="#ffffff" stroke-width="1.1" stroke-linecap="round"/>';
    case "celebrate":
      return '<path d="M 3.2 4.2 L 3.9 2.5 L 4.6 4.2 L 6.3 4.9 L 4.6 5.6 L 3.9 7.3 L 3.2 5.6 L 1.5 4.9 Z" fill="#22c55e"/><circle cx="20.6" cy="4.2" r="1.5" fill="#22c55e"/>';
  }
}

function buildPixelSvgPackFromSquareCanvas(
  squareCanvas: HTMLCanvasElement,
): GeneratedWebBotPetPack {
  const gridSize = 20;
  const gridCanvas = document.createElement("canvas");
  gridCanvas.width = gridSize;
  gridCanvas.height = gridSize;
  const gridCtx = gridCanvas.getContext("2d");
  if (!gridCtx) throw new Error("2D canvas context unavailable.");
  gridCtx.imageSmoothingEnabled = true;
  gridCtx.drawImage(squareCanvas, 0, 0, gridSize, gridSize);
  const { data } = gridCtx.getImageData(0, 0, gridSize, gridSize);

  const rects: Array<string> = [];
  for (let y = 0; y < gridSize; y += 1) {
    let x = 0;
    while (x < gridSize) {
      const idx = (y * gridSize + x) * 4;
      if ((data[idx + 3] ?? 0) < 96) {
        x += 1;
        continue;
      }
      const color = quantizeHex(data[idx] ?? 0, data[idx + 1] ?? 0, data[idx + 2] ?? 0);
      let run = 1;
      while (x + run < gridSize) {
        const nextIdx = (y * gridSize + x + run) * 4;
        if ((data[nextIdx + 3] ?? 0) < 96) break;
        const nextColor = quantizeHex(
          data[nextIdx] ?? 0,
          data[nextIdx + 1] ?? 0,
          data[nextIdx + 2] ?? 0,
        );
        if (nextColor !== color) break;
        run += 1;
      }
      rects.push(`<rect x="${x + 2}" y="${y + 2}" width="${run}" height="1" fill="${color}"/>`);
      x += run;
    }
  }

  const body = rects.join("");
  const encoder = new TextEncoder();
  const states: ReadonlyArray<BotPetPackState> = [
    "idle",
    "working",
    "attention",
    "stuck",
    "celebrate",
  ];
  const encodedByState = {} as Record<BotPetPackState, string>;
  const previewByState = {} as Record<BotPetPackState, string>;
  let totalBytes = 0;

  for (const state of states) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" shape-rendering="crispEdges"><g>${body}</g>${svgOverlayForState(state)}</svg>`;
    totalBytes += encoder.encode(svg).byteLength;
    const base64 = utf8ToBase64(svg);
    encodedByState[state] = base64;
    previewByState[state] = `data:image/svg+xml;base64,${base64}`;
  }

  return {
    format: "svg",
    frames: {
      idle: encodedByState.idle,
      working: encodedByState.working,
      attention: encodedByState.attention,
      stuck: encodedByState.stuck,
      celebrate: encodedByState.celebrate,
    },
    previewDataUrls: previewByState,
    totalBytes,
  };
}

async function canvasToWebpBytes(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Uint8Array | null> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((result) => resolve(result), "image/webp", quality);
  });
  if (blob === null || blob.type !== "image/webp") return null;
  return new Uint8Array(await blob.arrayBuffer());
}

async function tryBuildWebpStickerPackFromSquareCanvas(
  squareCanvas: HTMLCanvasElement,
): Promise<GeneratedWebBotPetPack | null> {
  const states: ReadonlyArray<BotPetPackState> = [
    "idle",
    "working",
    "attention",
    "stuck",
    "celebrate",
  ];
  const dim = BOT_PET_PACK_DIMENSION;

  for (const quality of [0.86, 0.72, 0.58]) {
    const encodedByState = {} as Record<BotPetPackState, string>;
    const previewByState = {} as Record<BotPetPackState, string>;
    let totalBytes = 0;
    let supported = true;

    for (const state of states) {
      const frameCanvas = document.createElement("canvas");
      frameCanvas.width = dim;
      frameCanvas.height = dim;
      const ctx = frameCanvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(squareCanvas, 0, 0, dim, dim);
      drawCanvasStateOverlay(ctx, dim, state);

      const bytes = await canvasToWebpBytes(frameCanvas, quality);
      if (bytes === null) {
        supported = false;
        break;
      }
      totalBytes += bytes.byteLength;
      const base64 = uint8ToBase64(bytes);
      encodedByState[state] = base64;
      previewByState[state] = `data:image/webp;base64,${base64}`;
    }

    if (!supported) return null;
    if (totalBytes <= BOT_PET_MAX_PACK_BYTES) {
      return {
        format: "webp",
        frames: {
          idle: encodedByState.idle,
          working: encodedByState.working,
          attention: encodedByState.attention,
          stuck: encodedByState.stuck,
          celebrate: encodedByState.celebrate,
        },
        previewDataUrls: previewByState,
        totalBytes,
      };
    }
  }
  return null;
}

async function tryBuildSpriteSheetPackFromImage(
  img: HTMLImageElement,
  spriteLayout: BotPetSpriteSheetLayout,
): Promise<GeneratedWebBotPetPack | null> {
  const srcCellW = Math.floor(img.naturalWidth / spriteLayout.cols);
  const srcCellH = Math.floor(img.naturalHeight / spriteLayout.rows);
  if (srcCellW < 32 || srcCellH < 32) return null;

  // Build crisp 128x128 static idle thumbnail from Row 0, Col 0 of the sprite sheet.
  const cellCanvas = document.createElement("canvas");
  cellCanvas.width = srcCellW;
  cellCanvas.height = srcCellH;
  const cellCtx = cellCanvas.getContext("2d");
  if (!cellCtx) return null;
  cellCtx.drawImage(img, 0, 0, srcCellW, srcCellH, 0, 0, srcCellW, srcCellH);
  const idleSquare = cropSubjectToSquareCanvas(cellCanvas, BOT_PET_PACK_DIMENSION);
  const idleBytes = await canvasToWebpBytes(idleSquare, 0.9);
  if (idleBytes === null || idleBytes.byteLength > BOT_PET_MAX_FRAME_BYTES) return null;

  const scaleCandidates = [1, 0.75, 0.5];
  const qualityCandidates = [0.86, 0.78, 0.68];

  for (const scale of scaleCandidates) {
    const targetCellW = Math.max(32, Math.floor((srcCellW * scale) / 2) * 2);
    const targetCellH = Math.max(32, Math.floor((srcCellH * scale) / 2) * 2);
    const targetW = targetCellW * spriteLayout.cols;
    const targetH = targetCellH * spriteLayout.rows;
    if (detectCodexSpriteSheetGrid(targetW, targetH) === null) continue;

    const sheetCanvas = document.createElement("canvas");
    sheetCanvas.width = targetW;
    sheetCanvas.height = targetH;
    const sheetCtx = sheetCanvas.getContext("2d");
    if (!sheetCtx) return null;
    sheetCtx.drawImage(img, 0, 0, targetW, targetH);

    for (const quality of qualityCandidates) {
      const sheetBytes = await canvasToWebpBytes(sheetCanvas, quality);
      if (sheetBytes === null) return null;
      const totalBytes = idleBytes.byteLength + sheetBytes.byteLength;
      if (
        sheetBytes.byteLength <= BOT_PET_MAX_SPRITESHEET_BYTES &&
        totalBytes <= BOT_PET_MAX_PACK_BYTES
      ) {
        const idleBase64 = uint8ToBase64(idleBytes);
        const sheetBase64 = uint8ToBase64(sheetBytes);
        const idleUrl = `data:image/webp;base64,${idleBase64}`;
        const sheetPreviewUrl = `data:image/webp;base64,${sheetBase64}`;
        return {
          format: "spritesheet",
          frames: {
            idle: idleBase64,
            sheet: sheetBase64,
          },
          previewDataUrls: {
            idle: idleUrl,
            working: idleUrl,
            attention: idleUrl,
            stuck: idleUrl,
            celebrate: idleUrl,
          },
          sheetPreviewUrl,
          spriteLayout,
          totalBytes,
        };
      }
    }
  }
  return null;
}

/**
 * Generates a custom Bot pet pack in the browser: auto-detects Codex `8×9`/`8×11` sprite sheets
 * in `sticker` mode, otherwise builds 5 static `128x128` WebP or `24x24` pixel SVG frames.
 */
export async function generateBotPetPackInBrowser(
  file: Blob,
  mode: WebPetCreationMode,
): Promise<GeneratedWebBotPetPack> {
  const img = await decodeImageElement(file);
  if (mode === "sticker") {
    const spriteLayout = detectCodexSpriteSheetGrid(img.naturalWidth, img.naturalHeight);
    if (spriteLayout !== null) {
      const spritePack = await tryBuildSpriteSheetPackFromImage(img, spriteLayout);
      if (spritePack !== null) return spritePack;
    }
  }

  const maxDim = 256;
  const scale = Math.min(1, maxDim / Math.max(1, img.naturalWidth, img.naturalHeight));
  const srcW = Math.max(1, Math.round(img.naturalWidth * scale));
  const srcH = Math.max(1, Math.round(img.naturalHeight * scale));

  const workCanvas = document.createElement("canvas");
  workCanvas.width = srcW;
  workCanvas.height = srcH;
  const workCtx = workCanvas.getContext("2d");
  if (!workCtx) throw new Error("2D canvas context unavailable.");
  workCtx.drawImage(img, 0, 0, srcW, srcH);

  const squareCanvas = cropSubjectToSquareCanvas(workCanvas, BOT_PET_PACK_DIMENSION);
  if (mode === "sticker") {
    const webp = await tryBuildWebpStickerPackFromSquareCanvas(squareCanvas);
    if (webp !== null) return webp;
  }
  return buildPixelSvgPackFromSquareCanvas(squareCanvas);
}
