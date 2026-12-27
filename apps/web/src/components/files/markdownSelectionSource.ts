import { decodeHTML } from "entities";

import {
  markdownHtmlComments,
  markdownReferenceDefinitions,
  markdownSelectionStructure,
  scanFootnoteDefCandidate,
  type SelectionCodeBlockSpan,
  type SelectionOffsetRange,
} from "~/markdown/wordsHast";

const HTML_TAG_START = /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])/y;
const HTML_ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const ESCAPABLE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

// CommonMark / cmark / Words cap nested parentheses inside link destinations.
const MAX_LINK_PAREN_DEPTH = 32;
const MAX_REF_LABEL_LENGTH = 999;

interface VerbatimSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

export interface VisibleMarkdownProjection {
  /** Line-aligned visible source preserving every `\n` at its original 1-based line. */
  readonly source: string;
  /**
   * Search view of `source` where multiline inline code spans collapse `\n` (and continuation
   * blockquote/indentation prefixes) to `" "` so CommonMark `<code>` text matches in place.
   */
  readonly searchable: string;
  /** Sorted UTF-16 start offset in `searchable` of each 0-based line in `source`. */
  readonly lineStarts: readonly number[];
}

export function lineAtSearchableOffset(
  projection: VisibleMarkdownProjection,
  offset: number,
): number {
  const { lineStarts } = projection;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function normalizeRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (!isSpaceOrTab(line.charCodeAt(i))) return false;
  }
  return true;
}

function isBlankLineAfterNewline(text: string, newlineIndex: number): boolean {
  let i = newlineIndex + 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10) return true;
    if (!isSpaceOrTab(code)) return false;
    i += 1;
  }
  return false;
}

function leadingColumns(line: string, startCol = 0): number {
  let col = startCol;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 32) col += 1;
    else if (code === 9) col += 4 - (col % 4);
    else break;
  }
  return col - startCol;
}

function stripLeadingColumns(
  line: string,
  count: number,
  startCol = 0,
): { readonly rest: string; readonly startCol: number } {
  let remaining = count;
  let col = startCol;
  let i = 0;
  while (i < line.length && remaining > 0) {
    const code = line.charCodeAt(i);
    if (code === 32) {
      remaining -= 1;
      col += 1;
      i += 1;
    } else if (code === 9) {
      const step = 4 - (col % 4);
      if (step <= remaining) {
        remaining -= step;
        col += step;
        i += 1;
      } else {
        return {
          rest: " ".repeat(step - remaining) + line.slice(i + 1),
          startCol: col + remaining,
        };
      }
    } else {
      break;
    }
  }
  return { rest: line.slice(i), startCol: col };
}

function stripExactContainerPrefix(
  line: string,
  quoteDepth: number,
  listIndent: number,
): { readonly rest: string; readonly startCol: number } | null {
  let rest = line;
  let startCol = 0;
  for (let q = 0; q < quoteDepth; q++) {
    const cols = leadingColumns(rest, startCol);
    if (cols >= 4) return null;
    let i = 0;
    while (i < rest.length && isSpaceOrTab(rest.charCodeAt(i))) i += 1;
    if (rest[i] !== ">") return null;
    const afterGtCol = startCol + cols + 1;
    rest = rest.slice(i + 1);
    if (rest.startsWith(" ")) {
      rest = rest.slice(1);
      startCol = afterGtCol + 1;
    } else if (rest.startsWith("\t")) {
      const tabStep = 4 - (afterGtCol % 4);
      rest = " ".repeat(tabStep - 1) + rest.slice(1);
      startCol = afterGtCol + 1;
    } else {
      startCol = afterGtCol;
    }
  }
  if (isBlankLine(rest)) return { rest: "", startCol };
  if (listIndent > 0) {
    if (leadingColumns(rest, startCol) < listIndent) return null;
    return stripLeadingColumns(rest, listIndent, startCol);
  }
  return { rest, startCol };
}

function countNewlines(text: string, start = 0, end = text.length): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function keepNewlines(text: string, start: number, end: number): string {
  const n = countNewlines(text, start, end);
  return n === 0 ? "" : "\n".repeat(n);
}

function matchFenceDelimiter(
  line: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
  let i = 0;
  while (i < line.length && i < 4 && line.charCodeAt(i) === 32) i += 1;
  if (i >= 4 || i >= line.length) return null;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let end = i;
  while (end < line.length && line[end] === ch) end += 1;
  const length = end - i;
  if (length < 3) return null;
  if (ch === "`" && line.indexOf("`", end) >= 0) return null;
  return { char: ch, length };
}

function isFenceCloseDelimiter(line: string, char: "`" | "~", minLength: number): boolean {
  let i = 0;
  while (i < line.length && i < 4 && line.charCodeAt(i) === 32) i += 1;
  if (i >= 4 || i >= line.length || line[i] !== char) return false;
  const start = i;
  while (i < line.length && line[i] === char) i += 1;
  if (i - start < minLength) return false;
  while (i < line.length) {
    if (!isSpaceOrTab(line.charCodeAt(i))) return false;
    i += 1;
  }
  return true;
}

/**
 * Formats a Words-parsed `<pre>` code block into line-aligned literal code text, hiding opening
 * and closing fence delimiter lines while preserving every `\n` at its original line number.
 */
function formatCodeBlockSpan(source: string, block: SelectionCodeBlockSpan): string {
  const rawNewlines = countNewlines(source, block.start, block.end);
  const rawLineCount = rawNewlines + 1;
  const firstNewline = source.indexOf("\n", block.start);
  const firstLine = source.slice(
    block.start,
    firstNewline >= 0 && firstNewline < block.end ? firstNewline : block.end,
  );
  const fenced = matchFenceDelimiter(firstLine) !== null;
  const trimmedCode = block.text.endsWith("\n") ? block.text.slice(0, -1) : block.text;
  const codeLines = trimmedCode.length === 0 ? [] : trimmedCode.split("\n");
  const outLines: string[] = new Array(rawLineCount).fill("");
  const targetOffset = fenced ? 1 : 0;
  for (let i = 0; i < codeLines.length && targetOffset + i < rawLineCount; i++) {
    outLines[targetOffset + i] = codeLines[i]!;
  }
  return outLines.join("\n");
}

interface HtmlScanState {
  failedMask: Uint8Array | null;
  nextBlank: number;
  nextBlankChecked: number;
  nextPiClose: number;
  nextCdataClose: number;
  nextDeclClose: number;
}

function createHtmlScanState(): HtmlScanState {
  return {
    failedMask: null,
    nextBlank: -1,
    nextBlankChecked: 0,
    nextPiClose: -1,
    nextCdataClose: -1,
    nextDeclClose: -1,
  };
}

function findNextBlankLine(text: string, from: number, state: HtmlScanState): number {
  if (state.nextBlank >= from) return state.nextBlank;
  let i = Math.max(from, state.nextBlankChecked);
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) {
      state.nextBlankChecked = text.length;
      state.nextBlank = Number.POSITIVE_INFINITY;
      return state.nextBlank;
    }
    if (isBlankLineAfterNewline(text, nl)) {
      state.nextBlankChecked = nl + 1;
      state.nextBlank = nl;
      return nl;
    }
    i = nl + 1;
  }
  state.nextBlankChecked = text.length;
  state.nextBlank = Number.POSITIVE_INFINITY;
  return state.nextBlank;
}

function findInlineHtmlEnd(text: string, openAngle: number, state: HtmlScanState): number {
  const next = text.charCodeAt(openAngle + 1);
  if (next === 63) {
    // Processing instruction `<?...?>` (cannot cross a blank line).
    if (state.nextPiClose < openAngle + 2) {
      const idx = text.indexOf("?>", openAngle + 2);
      state.nextPiClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
    }
    const blank = findNextBlankLine(text, openAngle + 2, state);
    return state.nextPiClose < blank ? state.nextPiClose + 1 : -1;
  }
  if (next === 33) {
    if (text.startsWith("<![CDATA[", openAngle)) {
      if (state.nextCdataClose < openAngle + 9) {
        const idx = text.indexOf("]]>", openAngle + 9);
        state.nextCdataClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
      }
      const blank = findNextBlankLine(text, openAngle + 9, state);
      return state.nextCdataClose < blank ? state.nextCdataClose + 2 : -1;
    }
    const afterBang = text.charCodeAt(openAngle + 2);
    if (isAsciiLetter(afterBang)) {
      if (state.nextDeclClose < openAngle + 3) {
        const idx = text.indexOf(">", openAngle + 3);
        state.nextDeclClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
      }
      const blank = findNextBlankLine(text, openAngle + 3, state);
      return state.nextDeclClose < blank ? state.nextDeclClose : -1;
    }
    return -1;
  }
  HTML_TAG_START.lastIndex = openAngle;
  if (!HTML_TAG_START.test(text)) return -1;
  return findHtmlTagEnd(text, openAngle, state);
}

/**
 * Given a Words-confirmed Markdown `<a>` span `[start, end)`, returns the hidden syntax span(s)
 * to strip (e.g. `(destination "title")` or `[ref]` or `<`/`>` autolink delimiters) while leaving
 * the visible link label intact at its exact original source line numbers.
 */
function hiddenSpansForLink(
  source: string,
  start: number,
  end: number,
  initialQuoteDepth: number,
  images: readonly SelectionOffsetRange[],
  imageStartIdx: number,
  links: readonly SelectionOffsetRange[],
  nestedLinkStartIdx: number,
): readonly VerbatimSpan[] {
  const raw = source.slice(start, end);
  if (raw.length === 0) return [];
  // CommonMark `<https://...>` / `<user@host>` autolink: strip only `<` and `>` (never multiline).
  if (raw[0] === "<" && raw[raw.length - 1] === ">") {
    return [{ start, end, replacement: raw.slice(1, -1) }];
  }
  // Bare GFM autolink (`https://...`, `www....`, email): no hidden syntax.
  if (raw[0] !== "[") return [];

  // Scan the link label `[...]` to locate its closing `]`, skipping escapes, inline code spans,
  // raw HTML constructs/comments, nested `<img>`/autolink `<a>` spans, and balanced brackets.
  const backtickClosers = computeNextBacktickClosers(raw, initialQuoteDepth);
  const htmlState = createHtmlScanState();
  let noCommentCloseAfter = Number.POSITIVE_INFINITY;
  let imgIdx = imageStartIdx;
  let nestedLinkIdx = nestedLinkStartIdx;
  let depth = 0;
  let labelClose = -1;
  let i = 0;

  while (i < raw.length) {
    const abs = start + i;
    while (imgIdx < images.length && images[imgIdx]!.end <= abs) imgIdx += 1;
    const img = images[imgIdx];
    if (img !== undefined && img.start === abs && img.end <= end) {
      i = img.end - start;
      continue;
    }
    while (nestedLinkIdx < links.length && links[nestedLinkIdx]!.end <= abs) nestedLinkIdx += 1;
    const nestedLink = links[nestedLinkIdx];
    if (
      nestedLink !== undefined &&
      nestedLink.start === abs &&
      nestedLink.start > start &&
      nestedLink.end <= end
    ) {
      i = nestedLink.end - start;
      continue;
    }

    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length && ESCAPABLE_PUNCTUATION.test(raw[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const closeEnd = backtickClosers.get(i);
      if (closeEnd !== undefined) {
        i = closeEnd;
      } else {
        let runEnd = i + 1;
        while (runEnd < raw.length && raw.charCodeAt(runEnd) === 96) runEnd += 1;
        i = runEnd;
      }
      continue;
    }
    if (ch === "<") {
      if (raw.startsWith("<!-->", i)) {
        i += 5;
        continue;
      }
      if (raw.startsWith("<!--->", i)) {
        i += 6;
        continue;
      }
      if (i < noCommentCloseAfter && raw.startsWith("<!--", i)) {
        const close = raw.indexOf("-->", i + 4);
        if (close >= 0) {
          i = close + 3;
          continue;
        }
        noCommentCloseAfter = i;
      }
      const htmlEnd = findInlineHtmlEnd(raw, i, htmlState);
      if (htmlEnd >= 0) {
        i = htmlEnd + 1;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        labelClose = i;
        break;
      }
    }
    i += 1;
  }

  if (labelClose < 0) {
    // Unrecognized link shape: hide conservatively rather than risking a wrong-line match.
    return [{ start, end, replacement: keepNewlines(source, start, end) }];
  }
  const tailStart = start + labelClose + 1;
  if (tailStart >= end) return [];
  return [{ start: tailStart, end, replacement: keepNewlines(source, tailStart, end) }];
}

function isFootnoteBlockBreak(line: string, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  const ch = line[i];
  if (ch === undefined) return false;
  if (ch === ">" || ch === "#") return true;
  if (ch === "-" || ch === "*" || ch === "+") {
    if (i + 1 === line.length || isSpaceOrTab(line.charCodeAt(i + 1))) return true;
  }
  if (ch === "-" || ch === "*" || ch === "_") {
    let count = 0;
    let ok = true;
    for (let k = i; k < line.length; k++) {
      if (line[k] === ch) count += 1;
      else if (!isSpaceOrTab(line.charCodeAt(k))) {
        ok = false;
        break;
      }
    }
    if (ok && count >= 3) return true;
  }
  if (ch >= "0" && ch <= "9") {
    let d = i;
    while (d < line.length && d - i < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
    if (
      (line[d] === "." || line[d] === ")") &&
      (d + 1 === line.length || isSpaceOrTab(line.charCodeAt(d + 1)))
    ) {
      return true;
    }
  }
  if (matchFenceDelimiter(line.slice(i)) !== null) return true;
  if (scanFootnoteDefCandidate(line) !== null) return true;
  return false;
}

function skipLineWhitespace(line: string, start: number): number {
  let i = start;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  return i;
}

function scanRefDefDestinationOnLine(line: string, start: number): number {
  let i = start;
  if (i >= line.length) return -1;
  if (line[i] === "<") {
    i += 1;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length && ESCAPABLE_PUNCTUATION.test(line[i + 1]!)) {
        i += 2;
        continue;
      }
      if (ch === "<") return -1;
      if (ch === ">") return i + 1;
      i += 1;
    }
    return -1;
  }
  let depth = 0;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code <= 32) break;
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && ESCAPABLE_PUNCTUATION.test(line[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      if (depth > MAX_LINK_PAREN_DEPTH) return -1;
    } else if (ch === ")") {
      if (depth === 0) return -1;
      depth -= 1;
    }
    i += 1;
  }
  return i > start && depth === 0 ? i : -1;
}

function scanTitleToLineEnd(line: string, start: number): boolean {
  if (start >= line.length) return false;
  const opener = line[start]!;
  if (opener !== '"' && opener !== "'" && opener !== "(") return false;
  const closer = opener === "(" ? ")" : opener;
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && ESCAPABLE_PUNCTUATION.test(line[i + 1]!)) {
      i += 2;
      continue;
    }
    if (opener === "(" && ch === "(") return false;
    if (ch === closer) {
      return skipLineWhitespace(line, i + 1) === line.length;
    }
    i += 1;
  }
  return false;
}

function parseLinkRefHeader(
  line: string,
): { readonly label: string; readonly afterColon: number } | null {
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line.charCodeAt(spaces) === 32) spaces += 1;
  if (spaces >= 4 || line[spaces] !== "[" || line[spaces + 1] === "^") return null;
  let j = spaces + 1;
  while (j < line.length && j - (spaces + 1) <= MAX_REF_LABEL_LENGTH) {
    const ch = line[j]!;
    if (ch === "\\" && j + 1 < line.length && ESCAPABLE_PUNCTUATION.test(line[j + 1]!)) {
      j += 2;
      continue;
    }
    if (ch === "[" || ch === "]") break;
    j += 1;
  }
  if (line[j] !== "]" || line[j + 1] !== ":") return null;
  const normalized = normalizeRefLabel(line.slice(spaces + 1, j));
  if (normalized.length === 0 || normalized.length > MAX_REF_LABEL_LENGTH) return null;
  return { label: normalized, afterColon: j + 2 };
}

function consumeLinkRefDef(
  lines: readonly string[],
  index: number,
  definedRefLabels: ReadonlySet<string>,
): number {
  const header = parseLinkRefHeader(lines[index]!);
  if (header === null || !definedRefLabels.has(header.label)) return 0;

  let destLineIndex = index;
  let pos = skipLineWhitespace(lines[index]!, header.afterColon);
  if (pos === lines[index]!.length) {
    if (index + 1 >= lines.length || isBlankLine(lines[index + 1]!)) return 0;
    destLineIndex = index + 1;
    pos = skipLineWhitespace(lines[destLineIndex]!, 0);
  }

  const destLine = lines[destLineIndex]!;
  const afterDest = scanRefDefDestinationOnLine(destLine, pos);
  if (afterDest < 0) return 0;

  const afterSpace = skipLineWhitespace(destLine, afterDest);
  if (afterSpace === destLine.length) {
    const nextLine = lines[destLineIndex + 1];
    if (
      nextLine !== undefined &&
      leadingColumns(nextLine) < 4 &&
      scanTitleToLineEnd(nextLine, skipLineWhitespace(nextLine, 0))
    ) {
      return destLineIndex - index + 2;
    }
    return destLineIndex - index + 1;
  }
  if (afterSpace > afterDest && scanTitleToLineEnd(destLine, afterSpace)) {
    return destLineIndex - index + 1;
  }
  return 0;
}

function lineQuotePrefixEnd(
  text: string,
  lineStart: number,
): {
  readonly quoteDepth: number;
  readonly afterQuotes: number;
} {
  let i = lineStart;
  let col = 0;
  let quoteDepth = 0;
  while (i < text.length) {
    let wsEnd = i;
    let wsCol = col;
    while (wsEnd < text.length && wsCol - col < 4) {
      const c = text.charCodeAt(wsEnd);
      if (c === 32) {
        wsCol += 1;
        wsEnd += 1;
      } else if (c === 9) {
        wsCol += 4 - (wsCol % 4);
        wsEnd += 1;
      } else {
        break;
      }
    }
    if (wsCol - col >= 4 || wsEnd >= text.length || text.charCodeAt(wsEnd) !== 62) break;
    quoteDepth += 1;
    i = wsEnd + 1;
    col = wsCol + 1;
    if (i < text.length && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) {
      col += text.charCodeAt(i) === 9 ? 4 - (col % 4) : 1;
      i += 1;
    }
  }
  return { quoteDepth, afterQuotes: i };
}

function isParagraphBreakLineAt(
  text: string,
  lineStart: number,
  prevQuoteDepth: number,
): {
  readonly breaks: boolean;
  readonly quoteDepth: number;
} {
  const { quoteDepth, afterQuotes } = lineQuotePrefixEnd(text, lineStart);
  if (quoteDepth > prevQuoteDepth) return { breaks: true, quoteDepth };
  let wsEnd = afterQuotes;
  while (wsEnd < text.length && isSpaceOrTab(text.charCodeAt(wsEnd))) wsEnd += 1;
  if (wsEnd >= text.length || text.charCodeAt(wsEnd) === 10) return { breaks: true, quoteDepth };
  let i = afterQuotes;
  let spaces = 0;
  while (i < text.length && spaces < 4 && text.charCodeAt(i) === 32) {
    spaces += 1;
    i += 1;
  }
  if (spaces >= 4) return { breaks: false, quoteDepth };
  const ch = text[i]!;
  if (ch === "#") {
    let h = i;
    while (h < text.length && h - i < 6 && text[h] === "#") h += 1;
    const afterH = text.charCodeAt(h);
    if (h >= text.length || afterH === 10 || afterH === 32 || afterH === 9) {
      return { breaks: true, quoteDepth };
    }
  }
  if (ch === "-" || ch === "*" || ch === "+") {
    const afterM = text.charCodeAt(i + 1);
    if (afterM === 32 || afterM === 9) return { breaks: true, quoteDepth };
  }
  if (ch === "1" && (text[i + 1] === "." || text[i + 1] === ")")) {
    const afterM = text.charCodeAt(i + 2);
    if (afterM === 32 || afterM === 9) return { breaks: true, quoteDepth };
  }
  return { breaks: false, quoteDepth };
}

function stripCodeSpanContinuationPrefix(line: string, maxQuotes: number): string {
  let i = 0;
  let col = 0;
  let strippedQuotes = 0;
  while (strippedQuotes < maxQuotes && i < line.length) {
    let wsEnd = i;
    let wsCol = col;
    while (wsEnd < line.length && wsCol - col < 4) {
      const c = line.charCodeAt(wsEnd);
      if (c === 32) {
        wsCol += 1;
        wsEnd += 1;
      } else if (c === 9) {
        wsCol += 4 - (wsCol % 4);
        wsEnd += 1;
      } else {
        break;
      }
    }
    if (wsCol - col >= 4 || wsEnd >= line.length || line.charCodeAt(wsEnd) !== 62) break;
    strippedQuotes += 1;
    i = wsEnd + 1;
    col = wsCol + 1;
    if (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
      col += line.charCodeAt(i) === 9 ? 4 - (col % 4) : 1;
      i += 1;
    }
  }
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  return line.slice(i);
}

/**
 * O(N) pre-scan mapping each backtick run's start offset to the end offset of the next run of the
 * same length within the same paragraph. Also records secondary opener slots at `start + 1`
 * (length `ticks - 1`) when a multi-backtick run is preceded by an odd number of backslashes
 * (e.g. `\\``code\``), without letting that escaped run falsely close an earlier code span.
 */
function computeNextBacktickClosers(text: string, initialQuoteDepth = 0): Map<number, number> {
  const closers = new Map<number, number>();
  if (!text.includes("`")) return closers;
  const lastStartByTicks = new Map<number, number>();
  const pendingEscapedByTicks = new Map<number, number[]>();
  let currentQuoteDepth = initialQuoteDepth;
  let consecutiveBackslashes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      const check = isParagraphBreakLineAt(text, i + 1, currentQuoteDepth);
      if (check.breaks || isBlankLineAfterNewline(text, i)) {
        lastStartByTicks.clear();
        pendingEscapedByTicks.clear();
        currentQuoteDepth = check.quoteDepth;
      }
      consecutiveBackslashes = 0;
      i += 1;
      continue;
    }
    if (code === 92) {
      consecutiveBackslashes += 1;
      i += 1;
      continue;
    }
    if (code !== 96) {
      consecutiveBackslashes = 0;
      i += 1;
      continue;
    }
    let runEnd = i + 1;
    while (runEnd < text.length && text.charCodeAt(runEnd) === 96) runEnd += 1;
    const ticks = runEnd - i;
    const prevStart = lastStartByTicks.get(ticks);
    if (prevStart !== undefined) closers.set(prevStart, runEnd);
    const pendingEscaped = pendingEscapedByTicks.get(ticks);
    if (pendingEscaped !== undefined) {
      for (const openStart of pendingEscaped) closers.set(openStart, runEnd);
      pendingEscapedByTicks.delete(ticks);
    }
    lastStartByTicks.set(ticks, i);
    if ((consecutiveBackslashes & 1) === 1 && ticks >= 2) {
      const reduced = ticks - 1;
      let list = pendingEscapedByTicks.get(reduced);
      if (list === undefined) {
        list = [];
        pendingEscapedByTicks.set(reduced, list);
      }
      list.push(i + 1);
    }
    consecutiveBackslashes = 0;
    i = runEnd;
  }
  return closers;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 || code === 58;
}

function isAttrNameChar(code: number): boolean {
  return isAttrNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

/**
 * Finds the closing `>` of a CommonMark Section 6.6 open or closing raw HTML tag starting at
 * `openAngle` without crossing a blank line. Memoizes failed attribute-loop and quoted-string
 * positions in `state.failedMask` so any adversarial repetition stays strictly O(N).
 */
function findHtmlTagEnd(text: string, openAngle: number, state: HtmlScanState): number {
  const len = text.length;
  let i = openAngle + 1;
  if (i >= len) return -1;
  const closing = text.charCodeAt(i) === 47;
  if (closing) i += 1;
  if (i >= len || !isAsciiLetter(text.charCodeAt(i))) return -1;
  i += 1;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45) i += 1;
    else break;
  }

  const skipTagWs = (): boolean => {
    let sawWs = false;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 32 || code === 9) {
        sawWs = true;
        i += 1;
      } else if (code === 10 && !isBlankLineAfterNewline(text, i)) {
        sawWs = true;
        i += 1;
      } else {
        break;
      }
    }
    return sawWs;
  };

  if (closing) {
    skipTagWs();
    return i < len && text.charCodeAt(i) === 62 ? i : -1;
  }

  const attrPositions: number[] = [];
  const markFailedAttrs = () => {
    if (
      attrPositions.length > 0 &&
      (state.failedMask !== null || attrPositions.length > 1 || i - openAngle > 64)
    ) {
      state.failedMask ??= new Uint8Array(len);
      for (const pos of attrPositions) state.failedMask[pos]! |= 4;
    }
  };

  while (i < len) {
    const sawWs = skipTagWs();
    if (i >= len) break;
    const code = text.charCodeAt(i);
    if (code === 62) return i;
    if (code === 47) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 62) return i + 1;
      break;
    }
    if (!sawWs || !isAttrNameStart(code)) break;
    if (state.failedMask !== null && (state.failedMask[i]! & 4) !== 0) break;
    attrPositions.push(i);

    i += 1;
    while (i < len && isAttrNameChar(text.charCodeAt(i))) i += 1;

    const afterName = i;
    skipTagWs();
    if (i < len && text.charCodeAt(i) === 61) {
      i += 1;
      skipTagWs();
      if (i >= len) break;
      const valStart = text.charCodeAt(i);
      if (valStart === 34 || valStart === 39) {
        const quoteBit = valStart === 34 ? 1 : 2;
        i += 1;
        const visited: number[] = [];
        let closed = false;
        while (i < len) {
          if (state.failedMask !== null && (state.failedMask[i]! & quoteBit) !== 0) break;
          visited.push(i);
          const c = text.charCodeAt(i);
          if (c === 10 && isBlankLineAfterNewline(text, i)) break;
          if (c === valStart) {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          state.failedMask ??= new Uint8Array(len);
          for (const pos of visited) state.failedMask[pos]! |= quoteBit;
          markFailedAttrs();
          return -1;
        }
      } else {
        const unquotedStart = i;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c <= 32 || c === 34 || c === 39 || c === 61 || c === 60 || c === 62 || c === 96) {
            break;
          }
          i += 1;
        }
        if (i === unquotedStart) break;
      }
    } else {
      i = afterName;
    }
  }
  markFailedAttrs();
  return -1;
}

interface ProjectionBuilder {
  source: string;
  searchable: string;
  readonly lineStarts: number[];
}

function appendVerbatimToProjection(builder: ProjectionBuilder, text: string): void {
  builder.source += text;
  if (!text.includes("\n")) {
    builder.searchable += text;
    return;
  }
  const base = builder.searchable.length;
  builder.searchable += text;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) builder.lineStarts.push(base + i + 1);
  }
}

/** Linear inline prose pass over text outside Words-parsed code blocks, links, images, and comments. */
function appendInlineProse(
  builder: ProjectionBuilder,
  chunk: string,
  initialQuoteDepth: number,
): void {
  const backtickClosers = computeNextBacktickClosers(chunk, initialQuoteDepth);
  const htmlState = createHtmlScanState();
  let currentQuoteDepth = initialQuoteDepth;
  let i = 0;

  while (i < chunk.length) {
    const ch = chunk[i]!;

    if (ch === "\n") {
      builder.source += "\n";
      builder.searchable += "\n";
      builder.lineStarts.push(builder.searchable.length);
      const nextLine = isParagraphBreakLineAt(chunk, i + 1, currentQuoteDepth);
      if (nextLine.breaks) currentQuoteDepth = nextLine.quoteDepth;
      i += 1;
      continue;
    }

    if (ch === "`") {
      const closeEnd = backtickClosers.get(i);
      if (closeEnd !== undefined) {
        const codeSpan = chunk.slice(i, closeEnd);
        builder.source += codeSpan;
        if (!codeSpan.includes("\n")) {
          builder.searchable += codeSpan;
        } else {
          const codeLines = codeSpan.split("\n");
          builder.searchable += codeLines[0]!;
          for (let k = 1; k < codeLines.length; k++) {
            builder.searchable += " ";
            builder.lineStarts.push(builder.searchable.length);
            builder.searchable += stripCodeSpanContinuationPrefix(codeLines[k]!, currentQuoteDepth);
          }
        }
        i = closeEnd;
      } else {
        let runEnd = i + 1;
        while (runEnd < chunk.length && chunk.charCodeAt(runEnd) === 96) runEnd += 1;
        const ticks = chunk.slice(i, runEnd);
        builder.source += ticks;
        builder.searchable += ticks;
        i = runEnd;
      }
      continue;
    }

    if (ch === "<") {
      const end = findInlineHtmlEnd(chunk, i, htmlState);
      if (end >= 0) {
        const nl = keepNewlines(chunk, i, end + 1);
        if (nl.length > 0) {
          appendVerbatimToProjection(builder, nl);
          currentQuoteDepth = lineQuotePrefixEnd(
            chunk,
            chunk.lastIndexOf("\n", end) + 1,
          ).quoteDepth;
        }
        i = end + 1;
        continue;
      }
    }

    if (ch === "\\" && i + 1 < chunk.length && ESCAPABLE_PUNCTUATION.test(chunk[i + 1]!)) {
      const escaped = chunk[i + 1]!;
      builder.source += escaped;
      builder.searchable += escaped;
      i += 2;
      continue;
    }

    if (ch === "&") {
      HTML_ENTITY.lastIndex = i;
      const entity = HTML_ENTITY.exec(chunk);
      if (entity) {
        const decoded = decodeHTML(entity[0]).replace(/[\r\n]/g, " ");
        builder.source += decoded;
        builder.searchable += decoded;
        i = HTML_ENTITY.lastIndex;
        continue;
      }
    }

    builder.source += ch;
    builder.searchable += ch;
    i += 1;
  }
}

function collectFootnoteDefSpans(
  lines: readonly string[],
  lineStarts: readonly number[],
  listIndents: readonly number[],
  blocked: readonly { readonly start: number; readonly end: number }[],
): readonly VerbatimSpan[] {
  const spans: VerbatimSpan[] = [];
  let blockIdx = 0;
  const isOffsetBlocked = (offset: number): boolean => {
    while (blockIdx < blocked.length && blocked[blockIdx]!.end <= offset) blockIdx += 1;
    const cur = blocked[blockIdx];
    return cur !== undefined && cur.start <= offset && cur.end > offset;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineStart = lineStarts[i]!;
    const line = lines[i]!;
    if (!line.includes("[^")) continue;
    const cand = scanFootnoteDefCandidate(line, listIndents[i] ?? 0);
    if (cand === null || isOffsetBlocked(lineStart + cand.bracketOffset)) continue;

    let endLine = i;
    let sawBlank = false;
    let openFence = matchFenceDelimiter(line.slice(cand.afterColonOffset).trimStart());
    for (let k = i + 1; k < lines.length; k++) {
      if (isOffsetBlocked(lineStarts[k]!)) break;
      const stripped = stripExactContainerPrefix(lines[k]!, cand.quoteDepth, cand.listIndent);
      if (stripped === null) break;
      if (openFence !== null) {
        const dedented =
          leadingColumns(stripped.rest, stripped.startCol) >= 4
            ? stripLeadingColumns(stripped.rest, 4, stripped.startCol)
            : stripped;
        endLine = k;
        if (isFenceCloseDelimiter(dedented.rest, openFence.char, openFence.length)) {
          openFence = null;
        }
        continue;
      }
      if (isBlankLine(stripped.rest)) {
        sawBlank = true;
        continue;
      }
      if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
        sawBlank = false;
        const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
        openFence = matchFenceDelimiter(dedented.rest);
        endLine = k;
        continue;
      }
      if (!sawBlank && !isFootnoteBlockBreak(stripped.rest, stripped.startCol)) {
        endLine = k;
        continue;
      }
      break;
    }

    const spanEnd = lineStarts[endLine]! + lines[endLine]!.length;
    spans.push({
      start: lineStart,
      end: spanEnd,
      replacement: endLine === i ? "" : "\n".repeat(endLine - i),
    });
    i = endLine;
  }
  return spans;
}

function projectWithWords(
  normalized: string,
  options: {
    readonly stripFootnoteDefs: boolean;
    readonly referenceDefinitions: readonly string[];
    readonly extraDefinitionsForWords?: readonly string[];
  },
): VisibleMarkdownProjection {
  const lines = normalized.split("\n");
  const lineStarts: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = offset;
    offset += lines[i]!.length + 1;
  }

  const structure =
    options.extraDefinitionsForWords !== undefined
      ? markdownSelectionStructure(normalized, {
          extraDefinitions: options.extraDefinitionsForWords,
        })
      : markdownSelectionStructure(normalized);
  const comments = normalized.includes("<!--") ? markdownHtmlComments(normalized) : [];

  const spans: VerbatimSpan[] = [];
  for (const block of structure.codeBlocks) {
    spans.push({
      start: block.start,
      end: block.end,
      replacement: formatCodeBlockSpan(normalized, block),
    });
  }
  const quoteDepthAt = (pos: number): number => {
    const lineStart = pos === 0 ? 0 : normalized.lastIndexOf("\n", pos - 1) + 1;
    return lineQuotePrefixEnd(normalized, lineStart).quoteDepth;
  };
  let linkImgIdx = 0;
  for (let linkIdx = 0; linkIdx < structure.links.length; linkIdx++) {
    const link = structure.links[linkIdx]!;
    while (
      linkImgIdx < structure.images.length &&
      structure.images[linkImgIdx]!.end <= link.start
    ) {
      linkImgIdx += 1;
    }
    spans.push(
      ...hiddenSpansForLink(
        normalized,
        link.start,
        link.end,
        quoteDepthAt(link.start),
        structure.images,
        linkImgIdx,
        structure.links,
        linkIdx + 1,
      ),
    );
  }
  for (const img of structure.images) {
    spans.push({
      start: img.start,
      end: img.end,
      replacement: keepNewlines(normalized, img.start, img.end),
    });
  }
  for (const comment of comments) {
    spans.push({
      start: comment.start,
      end: comment.end,
      replacement: keepNewlines(normalized, comment.start, comment.end),
    });
  }

  const blocked = [...structure.codeBlocks, ...comments].sort((a, b) => a.start - b.start);

  if (options.referenceDefinitions.length > 0 && normalized.includes("]:")) {
    const definedRefLabels = new Set<string>();
    for (const def of options.referenceDefinitions) {
      const sep = def.indexOf("]: <");
      if (def.startsWith("[") && sep > 1) {
        definedRefLabels.add(normalizeRefLabel(def.slice(1, sep)));
      }
    }
    let blockIdx = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineStart = lineStarts[i]!;
      while (blockIdx < blocked.length && blocked[blockIdx]!.end <= lineStart) blockIdx += 1;
      const cur = blocked[blockIdx];
      if (cur !== undefined && cur.start <= lineStart && cur.end > lineStart) continue;
      const consumed = consumeLinkRefDef(lines, i, definedRefLabels);
      if (consumed > 0) {
        const endLine = i + consumed - 1;
        spans.push({
          start: lineStart,
          end: lineStarts[endLine]! + lines[endLine]!.length,
          replacement: consumed === 1 ? "" : "\n".repeat(consumed - 1),
        });
        i = endLine;
      }
    }
  }

  if (options.stripFootnoteDefs && normalized.includes("[^")) {
    spans.push(...collectFootnoteDefSpans(lines, lineStarts, structure.listIndents, blocked));
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const builder: ProjectionBuilder = { source: "", searchable: "", lineStarts: [0] };
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      appendInlineProse(builder, normalized.slice(cursor, span.start), quoteDepthAt(cursor));
    }
    appendVerbatimToProjection(builder, span.replacement);
    cursor = span.end;
  }
  if (cursor < normalized.length) {
    appendInlineProse(builder, normalized.slice(cursor), quoteDepthAt(cursor));
  }
  return builder;
}

/**
 * Projects Markdown body source into line-aligned visible text and a line-mapped searchable view
 * for selection lookup, hiding non-rendered syntax while keeping every `\n` at its exact line.
 */
export function visibleMarkdownProjection(
  markdown: string,
  referenceSource: string = markdown,
): VisibleMarkdownProjection {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const normalizedRef =
    referenceSource === markdown ? normalized : referenceSource.replace(/\r\n?/g, "\n");
  const referenceDefinitions = normalizedRef.includes("]:")
    ? markdownReferenceDefinitions(normalizedRef)
    : [];
  return projectWithWords(normalized, {
    stripFootnoteDefs: true,
    referenceDefinitions,
    ...(referenceSource !== markdown && referenceDefinitions.length > 0
      ? { extraDefinitionsForWords: referenceDefinitions }
      : {}),
  });
}

export function visibleMarkdownSource(
  markdown: string,
  referenceSource: string = markdown,
): string {
  return visibleMarkdownProjection(markdown, referenceSource).source;
}

/**
 * Projects a single footnote definition starting at 0-based `defStartLine` in `markdown` into
 * line-aligned visible text and a line-mapped searchable view whose line 0 is `defStartLine`.
 */
export function visibleFootnoteProjection(
  markdown: string,
  defStartLine: number,
): VisibleMarkdownProjection | null {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const startLine = lines[defStartLine];
  if (startLine === undefined) return null;

  const structure = markdownSelectionStructure(normalized);
  const cand = scanFootnoteDefCandidate(startLine, structure.listIndents[defStartLine] ?? 0);
  if (cand === null) return null;

  const afterColon = startLine.slice(cand.afterColonOffset);
  let firstBodyLine: string;
  let firstStartCol: number;
  if (afterColon.startsWith(" ")) {
    firstBodyLine = afterColon.slice(1);
    firstStartCol = cand.afterColonCol + 1;
  } else if (afterColon.startsWith("\t")) {
    const step = 4 - (cand.afterColonCol % 4);
    firstBodyLine = " ".repeat(step - 1) + afterColon.slice(1);
    firstStartCol = cand.afterColonCol + 1;
  } else {
    firstBodyLine = afterColon;
    firstStartCol = cand.afterColonCol;
  }
  // Normalize line 0's leading whitespace to column 0 using its exact tab stop from `firstStartCol`.
  const firstCols = leadingColumns(firstBodyLine, firstStartCol);
  if (firstCols >= 4) {
    firstBodyLine = "    " + firstBodyLine.trimStart();
  } else {
    firstBodyLine = firstBodyLine.trimStart();
  }

  const extracted: string[] = [firstBodyLine];
  let sawBlank = false;
  let openFence = matchFenceDelimiter(firstBodyLine);

  for (let index = defStartLine + 1; index < lines.length; index++) {
    const stripped = stripExactContainerPrefix(lines[index]!, cand.quoteDepth, cand.listIndent);
    if (stripped === null) break;
    if (openFence !== null) {
      const dedented =
        leadingColumns(stripped.rest, stripped.startCol) >= 4
          ? stripLeadingColumns(stripped.rest, 4, stripped.startCol)
          : stripped;
      extracted.push(dedented.rest);
      if (isFenceCloseDelimiter(dedented.rest, openFence.char, openFence.length)) openFence = null;
      continue;
    }
    if (isBlankLine(stripped.rest)) {
      sawBlank = true;
      extracted.push("");
      continue;
    }
    if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
      sawBlank = false;
      const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
      openFence = matchFenceDelimiter(dedented.rest);
      extracted.push(dedented.rest);
      continue;
    }
    if (!sawBlank && !isFootnoteBlockBreak(stripped.rest, stripped.startCol)) {
      extracted.push(stripped.rest);
      continue;
    }
    break;
  }
  while (extracted.length > 1 && extracted.at(-1) === "") extracted.pop();

  const referenceDefinitions = normalized.includes("]:")
    ? markdownReferenceDefinitions(normalized)
    : [];
  return projectWithWords(extracted.join("\n"), {
    stripFootnoteDefs: false,
    referenceDefinitions,
    ...(referenceDefinitions.length > 0 ? { extraDefinitionsForWords: referenceDefinitions } : {}),
  });
}

export function visibleFootnoteSource(markdown: string, defStartLine: number): string | null {
  return visibleFootnoteProjection(markdown, defStartLine)?.source ?? null;
}
