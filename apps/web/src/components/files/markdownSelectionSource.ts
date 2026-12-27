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
  /** When true, newlines in `replacement` advance `source`/`lineStarts` without breaking `searchable` lines. */
  readonly collapseSearchableNewlines?: boolean;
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

interface LineContainers {
  /** UTF-16 length of the container prefix (`>` / list indent / list markers) on each line. */
  readonly prefixEnds: readonly number[];
  /** Whether each line breaks a preceding paragraph (blank, blocked, block starter, or deeper `>`). */
  readonly paragraphBreaks: readonly boolean[];
  /** Whether each line is blank after its container prefix. */
  readonly blanks: readonly boolean[];
  /** Hidden link reference definitions stripped from finalized paragraphs during container scanning. */
  readonly refDefSpans: readonly VerbatimSpan[];
  /** Sorted, non-overlapping CommonMark §4.6 HTML block ranges (Types 1–7). */
  readonly htmlBlockSpans: readonly SelectionOffsetRange[];
}

interface HtmlScanState {
  failedMask: Uint8Array | null;
  nextBreakPos: number;
  nextBreakChecked: number;
  nextBreakLine: number;
  nextPiClose: number;
  nextCdataClose: number;
  nextDeclClose: number;
}

function createHtmlScanState(startLine: number): HtmlScanState {
  return {
    failedMask: null,
    nextBreakPos: -1,
    nextBreakChecked: 0,
    nextBreakLine: startLine,
    nextPiClose: -1,
    nextCdataClose: -1,
    nextDeclClose: -1,
  };
}

function findNextBlankLine(
  text: string,
  from: number,
  lineContainers: LineContainers,
  state: HtmlScanState,
): number {
  if (state.nextBreakPos >= from) return state.nextBreakPos;
  let i = state.nextBreakChecked;
  let curLine = state.nextBreakLine;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) {
      state.nextBreakChecked = text.length;
      state.nextBreakLine = curLine;
      state.nextBreakPos = Number.POSITIVE_INFINITY;
      return state.nextBreakPos;
    }
    curLine += 1;
    i = nl + 1;
    if (nl >= from && (lineContainers.blanks[curLine] || isBlankLineAfterNewline(text, nl))) {
      state.nextBreakChecked = i;
      state.nextBreakLine = curLine;
      state.nextBreakPos = nl;
      return nl;
    }
  }
  state.nextBreakChecked = text.length;
  state.nextBreakLine = curLine;
  state.nextBreakPos = Number.POSITIVE_INFINITY;
  return state.nextBreakPos;
}

interface InlineHtmlMatch {
  readonly end: number;
  readonly keepVerbatim: boolean;
}

function findInlineHtmlEnd(
  text: string,
  openAngle: number,
  openAngleLine: number,
  lineContainers: LineContainers,
  state: HtmlScanState,
): InlineHtmlMatch | null {
  const next = text.charCodeAt(openAngle + 1);
  if (next === 63) {
    // Processing instruction `<?...?>` (cannot cross a blank line).
    if (state.nextPiClose < openAngle + 2) {
      const idx = text.indexOf("?>", openAngle + 2);
      state.nextPiClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
    }
    const blank = findNextBlankLine(text, openAngle + 2, lineContainers, state);
    return state.nextPiClose < blank ? { end: state.nextPiClose + 1, keepVerbatim: false } : null;
  }
  if (next === 33) {
    if (text.startsWith("<![CDATA[", openAngle)) {
      if (state.nextCdataClose < openAngle + 9) {
        const idx = text.indexOf("]]>", openAngle + 9);
        state.nextCdataClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
      }
      const blank = findNextBlankLine(text, openAngle + 9, lineContainers, state);
      return state.nextCdataClose < blank
        ? { end: state.nextCdataClose + 2, keepVerbatim: false }
        : null;
    }
    const afterBang = text.charCodeAt(openAngle + 2);
    if (isAsciiLetter(afterBang)) {
      if (state.nextDeclClose < openAngle + 3) {
        const idx = text.indexOf(">", openAngle + 3);
        state.nextDeclClose = idx >= 0 ? idx : Number.POSITIVE_INFINITY;
      }
      const blank = findNextBlankLine(text, openAngle + 3, lineContainers, state);
      return state.nextDeclClose < blank ? { end: state.nextDeclClose, keepVerbatim: false } : null;
    }
    return null;
  }
  HTML_TAG_START.lastIndex = openAngle;
  if (!HTML_TAG_START.test(text)) return null;
  return findHtmlTagEnd(text, openAngle, openAngleLine, lineContainers, state);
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
  startLine: number,
  lineContainers: LineContainers,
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
  const backtickClosers = computeNextBacktickClosers(raw, startLine, lineContainers);
  const htmlState = createHtmlScanState(startLine);
  let noCommentCloseAfter = Number.POSITIVE_INFINITY;
  let imgIdx = imageStartIdx;
  let nestedLinkIdx = nestedLinkStartIdx;
  let curLine = startLine;
  let depth = 0;
  let labelClose = -1;
  let i = 0;

  while (i < raw.length) {
    const abs = start + i;
    while (imgIdx < images.length && images[imgIdx]!.end <= abs) imgIdx += 1;
    const img = images[imgIdx];
    if (img !== undefined && img.start === abs && img.end <= end) {
      const next = img.end - start;
      curLine += countNewlines(raw, i, next);
      i = next;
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
      const next = nestedLink.end - start;
      curLine += countNewlines(raw, i, next);
      i = next;
      continue;
    }

    const ch = raw[i]!;
    if (ch === "\n") {
      curLine += 1;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length && ESCAPABLE_PUNCTUATION.test(raw[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const closeEnd = backtickClosers.get(i);
      if (closeEnd !== undefined) {
        curLine += countNewlines(raw, i, closeEnd);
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
          curLine += countNewlines(raw, i, close + 3);
          i = close + 3;
          continue;
        }
        noCommentCloseAfter = i;
      }
      const htmlEnd = findInlineHtmlEnd(raw, i, curLine, lineContainers, htmlState);
      if (htmlEnd !== null) {
        curLine += countNewlines(raw, i, htmlEnd.end + 1);
        i = htmlEnd.end + 1;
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
  if (matchHtmlBlockStart(line, i, false) > 0) return true;
  if (scanFootnoteDefCandidate(line) !== null) return true;
  return false;
}

function isFootnoteLeafBreak(line: string, startCol: number, inOpenParagraph: boolean): boolean {
  if (leadingColumns(line, startCol) >= 4) return true;
  const i = skipLineWhitespace(line, 0);
  const ch = line[i];
  if (ch === undefined) return false;
  if (ch === "#") {
    let h = i;
    while (h < line.length && h - i < 6 && line[h] === "#") h += 1;
    return h === line.length || isSpaceOrTab(line.charCodeAt(h));
  }
  if (ch === "=" || ch === "-") {
    let runEnd = i;
    while (runEnd < line.length && line[runEnd] === ch) runEnd += 1;
    if (skipLineWhitespace(line, runEnd) === line.length) {
      if (inOpenParagraph) return true;
      if (ch === "-" && runEnd - i >= 3) return true;
    }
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
  return false;
}

function isGfmTagfilteredStart(text: string, openAngle: number): boolean {
  let i = openAngle + 1;
  if (i >= text.length) return false;
  if (text.charCodeAt(i) === 47) i += 1;
  if (i >= text.length || !isAsciiLetter(text.charCodeAt(i))) return false;
  const start = i;
  i += 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45) i += 1;
    else break;
  }
  const after = i < text.length ? text.charCodeAt(i) : -1;
  if (after !== 32 && after !== 9 && after !== 10 && after !== 12 && after !== 47 && after !== 62) {
    return false;
  }
  return GFM_TAGFILTER_TAGS.has(text.slice(start, i).toLowerCase());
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

function scanMultilineTitle(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  startPos: number,
  prefixEnds: readonly number[],
  unclosedTitleLimits: Map<string, number>,
): number {
  const firstContent = lines[startLine]!.slice(prefixEnds[startLine] ?? 0);
  if (startPos >= firstContent.length) return -1;
  const opener = firstContent[startPos]!;
  if (opener !== '"' && opener !== "'" && opener !== "(") return -1;
  const closer = opener === "(" ? ")" : opener;
  if ((unclosedTitleLimits.get(opener) ?? -1) >= startLine) return -1;

  for (let lineIdx = startLine; lineIdx <= endLine; lineIdx++) {
    const content = lines[lineIdx]!.slice(prefixEnds[lineIdx] ?? 0);
    let i = lineIdx === startLine ? startPos + 1 : 0;
    while (i < content.length) {
      const ch = content[i]!;
      if (ch === "\\" && i + 1 < content.length && ESCAPABLE_PUNCTUATION.test(content[i + 1]!)) {
        i += 2;
        continue;
      }
      if (opener === "(" && ch === "(") return -1;
      if (ch === closer) {
        return skipLineWhitespace(content, i + 1) === content.length ? lineIdx : -1;
      }
      i += 1;
    }
  }
  unclosedTitleLimits.set(opener, endLine);
  return -1;
}

function parseLinkRefHeader(
  lines: readonly string[],
  index: number,
  endLine: number,
  prefixEnds: readonly number[],
  allowAnyIndent: boolean,
): { readonly label: string; readonly endLine: number; readonly afterColon: number } | null {
  const firstContent = lines[index]!.slice(prefixEnds[index] ?? 0);
  let spaces = 0;
  if (allowAnyIndent) {
    spaces = skipLineWhitespace(firstContent, 0);
  } else {
    while (spaces < firstContent.length && spaces < 4 && firstContent.charCodeAt(spaces) === 32) {
      spaces += 1;
    }
    if (spaces >= 4) return null;
  }
  if (firstContent[spaces] !== "[") return null;
  let rawLabel = "";
  let chars = 0;

  for (let lineIdx = index; lineIdx <= endLine; lineIdx++) {
    if (lineIdx > index) {
      rawLabel += " ";
      chars += 1;
      if (chars > MAX_REF_LABEL_LENGTH) return null;
    }
    const content = lines[lineIdx]!.slice(prefixEnds[lineIdx] ?? 0);
    let j = lineIdx === index ? spaces + 1 : 0;
    while (j < content.length && chars <= MAX_REF_LABEL_LENGTH) {
      const ch = content[j]!;
      if (ch === "\\" && j + 1 < content.length && ESCAPABLE_PUNCTUATION.test(content[j + 1]!)) {
        rawLabel += ch + content[j + 1]!;
        j += 2;
        chars += 2;
        continue;
      }
      if (ch === "[") return null;
      if (ch === "]") {
        if (content[j + 1] !== ":") return null;
        const normalized = normalizeRefLabel(rawLabel);
        if (normalized.length === 0 || normalized.length > MAX_REF_LABEL_LENGTH) return null;
        return { label: normalized, endLine: lineIdx, afterColon: j + 2 };
      }
      rawLabel += ch;
      j += 1;
      chars += 1;
    }
    if (chars > MAX_REF_LABEL_LENGTH) return null;
  }
  return null;
}

function consumeLinkRefDef(
  lines: readonly string[],
  index: number,
  endLine: number,
  definedRefLabels: ReadonlySet<string>,
  prefixEnds: readonly number[],
  unclosedTitleLimits: Map<string, number>,
  allowAnyIndent: boolean,
): number {
  const header = parseLinkRefHeader(lines, index, endLine, prefixEnds, allowAnyIndent);
  if (header === null || !definedRefLabels.has(header.label)) return 0;

  let destLineIndex = header.endLine;
  const headerContent = lines[destLineIndex]!.slice(prefixEnds[destLineIndex] ?? 0);
  let pos = skipLineWhitespace(headerContent, header.afterColon);
  if (pos === headerContent.length) {
    const nextIdx = destLineIndex + 1;
    if (nextIdx > endLine) return 0;
    destLineIndex = nextIdx;
    pos = skipLineWhitespace(lines[destLineIndex]!.slice(prefixEnds[destLineIndex] ?? 0), 0);
  }

  const destLine = lines[destLineIndex]!.slice(prefixEnds[destLineIndex] ?? 0);
  const afterDest = scanRefDefDestinationOnLine(destLine, pos);
  if (afterDest < 0) return 0;

  const afterSpace = skipLineWhitespace(destLine, afterDest);
  if (afterSpace === destLine.length) {
    const nextIdx = destLineIndex + 1;
    if (nextIdx <= endLine) {
      const nextContent = lines[nextIdx]!.slice(prefixEnds[nextIdx] ?? 0);
      const titleEndLine = scanMultilineTitle(
        lines,
        nextIdx,
        endLine,
        skipLineWhitespace(nextContent, 0),
        prefixEnds,
        unclosedTitleLimits,
      );
      if (titleEndLine >= 0) return titleEndLine - index + 1;
    }
    return destLineIndex - index + 1;
  }
  if (afterSpace > afterDest) {
    const titleEndLine = scanMultilineTitle(
      lines,
      destLineIndex,
      endLine,
      afterSpace,
      prefixEnds,
      unclosedTitleLimits,
    );
    if (titleEndLine >= 0) return titleEndLine - index + 1;
  }
  return 0;
}

// GFM §6.11 disallowed raw HTML tags: Words escapes their `<` to `&lt;`, so they render verbatim.
const GFM_TAGFILTER_TAGS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

const HTML_BLOCK_TYPE1_TAGS = new Set(["pre", "script", "style", "textarea"]);
const HTML_BLOCK_TYPE1_END = /<\/(?:pre|script|style|textarea)>/i;
const HTML_BLOCK_TYPE6_TAGS = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
]);

/** Matches a complete single-line CommonMark §6.6 open or closing tag followed only by spaces/tabs. */
function isType7HtmlBlockLine(line: string, cp: number): boolean {
  const len = line.length;
  let i = cp + 1;
  if (i >= len) return false;
  const closing = line.charCodeAt(i) === 47;
  if (closing) i += 1;
  if (i >= len || !isAsciiLetter(line.charCodeAt(i))) return false;
  i += 1;
  while (i < len) {
    const code = line.charCodeAt(i);
    if (isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45) i += 1;
    else break;
  }
  if (closing) {
    while (i < len && isSpaceOrTab(line.charCodeAt(i))) i += 1;
    if (i >= len || line.charCodeAt(i) !== 62) return false;
    return skipLineWhitespace(line, i + 1) === len;
  }
  while (i < len) {
    const wsStart = i;
    while (i < len && isSpaceOrTab(line.charCodeAt(i))) i += 1;
    if (i >= len) return false;
    const code = line.charCodeAt(i);
    if (code === 62) return skipLineWhitespace(line, i + 1) === len;
    if (code === 47) {
      return (
        i + 1 < len && line.charCodeAt(i + 1) === 62 && skipLineWhitespace(line, i + 2) === len
      );
    }
    if (i === wsStart || !isAttrNameStart(code)) return false;
    i += 1;
    while (i < len && isAttrNameChar(line.charCodeAt(i))) i += 1;
    const afterName = i;
    while (i < len && isSpaceOrTab(line.charCodeAt(i))) i += 1;
    if (i < len && line.charCodeAt(i) === 61) {
      i += 1;
      while (i < len && isSpaceOrTab(line.charCodeAt(i))) i += 1;
      if (i >= len) return false;
      const valStart = line.charCodeAt(i);
      if (valStart === 34 || valStart === 39) {
        i += 1;
        while (i < len && line.charCodeAt(i) !== valStart) i += 1;
        if (i >= len) return false;
        i += 1;
      } else {
        const uStart = i;
        while (i < len) {
          const c = line.charCodeAt(i);
          if (c <= 32 || c === 34 || c === 39 || c === 61 || c === 60 || c === 62 || c === 96) {
            break;
          }
          i += 1;
        }
        if (i === uStart) return false;
      }
    } else {
      i = afterName;
    }
  }
  return false;
}

/** Matches CommonMark §4.6 HTML block start conditions (Types 1–7); returns 0 when not an HTML block. */
function matchHtmlBlockStart(line: string, cp: number, allowType7: boolean): number {
  if (line.charCodeAt(cp) !== 60) return 0;
  const next = line.charCodeAt(cp + 1);
  if (next === 63) return 3;
  if (next === 33) {
    if (line.startsWith("<!--", cp)) return 2;
    if (line.startsWith("<![CDATA[", cp)) return 5;
    if (isAsciiLetter(line.charCodeAt(cp + 2))) return 4;
    return 0;
  }
  const closing = next === 47;
  const nameStart = closing ? cp + 2 : cp + 1;
  if (nameStart >= line.length || !isAsciiLetter(line.charCodeAt(nameStart))) return 0;
  let nameEnd = nameStart + 1;
  while (nameEnd < line.length) {
    const code = line.charCodeAt(nameEnd);
    if (isAsciiLetter(code) || (code >= 48 && code <= 57)) nameEnd += 1;
    else break;
  }
  const nextAfterName = nameEnd < line.length ? line.charCodeAt(nameEnd) : -1;
  const isWordEnd =
    nextAfterName === -1 || nextAfterName === 32 || nextAfterName === 9 || nextAfterName === 62;
  const isType6End = isWordEnd || (nextAfterName === 47 && line.charCodeAt(nameEnd + 1) === 62);
  if (isWordEnd || isType6End) {
    const tag = line.slice(nameStart, nameEnd).toLowerCase();
    if (!closing && isWordEnd && HTML_BLOCK_TYPE1_TAGS.has(tag)) return 1;
    if (isType6End && HTML_BLOCK_TYPE6_TAGS.has(tag)) return 6;
  }
  if (allowType7 && isType7HtmlBlockLine(line, cp)) return 7;
  return 0;
}

function htmlBlockLineCloses(type: number, text: string): boolean {
  switch (type) {
    case 1:
      return HTML_BLOCK_TYPE1_END.test(text);
    case 2:
      return text.includes("-->");
    case 3:
      return text.includes("?>");
    case 4:
      return text.includes(">");
    case 5:
      return text.includes("]]>");
    default:
      return false;
  }
}

type ContainerSegment =
  | { readonly kind: "q" }
  | { readonly kind: "li"; readonly contentCol: number };

interface OpenHtmlBlock {
  readonly type: number;
  readonly path: readonly ContainerSegment[];
  readonly lastQuoteIndex: number;
  readonly startOffset: number;
  lastLineEnd: number;
}

interface OpenListItem {
  readonly contentCol: number;
  readonly startLine: number;
  emptyMarker: boolean;
}

/**
 * O(N) pre-pass computing each line's container prefix, paragraph-break flag, blank flag, and
 * hidden link reference definitions using Words' parsed `<li>` starts and CommonMark paragraph
 * finalization rules (stripping leading link definitions before resolving Setext underlines).
 */
function computeLineContainers(
  lines: readonly string[],
  lineStarts: readonly number[],
  listItems: readonly SelectionOffsetRange[],
  blocked: readonly { readonly start: number; readonly end: number }[],
  definedRefLabels: ReadonlySet<string>,
): LineContainers {
  const n = lines.length;
  const prefixEnds: number[] = new Array(n);
  const paragraphBreaks: boolean[] = new Array(n);
  const blanks: boolean[] = new Array(n);
  const refDefSpans: VerbatimSpan[] = [];
  const htmlBlockSpans: SelectionOffsetRange[] = [];
  const unclosedTitleLimits = new Map<string, number>();

  const activeListsByQuote: OpenListItem[][] = [];
  let pendingEmptyDepths: number[] = [];
  let blockIdx = 0;
  let liIdx = 0;
  let prevPath: ContainerSegment[] = [];
  let prevWasBreak = true;
  let paraStart = -1;
  let openHtmlBlock: OpenHtmlBlock | null = null;

  const pruneListsDeeperThan = (depth: number) => {
    while (activeListsByQuote.length > depth + 1) activeListsByQuote.pop();
  };

  const flushParagraph = (endLine: number): number => {
    if (paraStart < 0) return endLine + 1;
    const startLine = paraStart;
    paraStart = -1;
    if (definedRefLabels.size === 0 || startLine > endLine) return startLine;
    let cur = startLine;
    while (cur <= endLine) {
      const consumed = consumeLinkRefDef(
        lines,
        cur,
        endLine,
        definedRefLabels,
        prefixEnds,
        unclosedTitleLimits,
        cur > startLine,
      );
      if (consumed <= 0) break;
      const defEnd = cur + consumed - 1;
      refDefSpans.push({
        start: lineStarts[cur]!,
        end: lineStarts[defEnd]! + lines[defEnd]!.length,
        replacement: consumed === 1 ? "" : "\n".repeat(consumed - 1),
      });
      cur = defEnd + 1;
    }
    return cur;
  };

  for (let idx = 0; idx < n; idx++) {
    const line = lines[idx]!;
    const lineStart = lineStarts[idx]!;
    while (blockIdx < blocked.length && blocked[blockIdx]!.end <= lineStart) blockIdx += 1;
    while (liIdx < listItems.length && listItems[liIdx]!.start < lineStart) liIdx += 1;

    const curBlock = blocked[blockIdx];
    const isBlocked =
      curBlock !== undefined && curBlock.start <= lineStart && curBlock.end > lineStart;
    const lineEnd = lineStart + line.length;
    let pos = 0;
    let col = 0;
    let pendingSpaces = 0;
    let quoteDepth = 0;
    let levelOriginCol = 0;
    let appliedIndentAtDepth = -1;
    let matchedListsAtCurQuote = 0;
    let diverged = false;
    const curPath: ContainerSegment[] = [];
    const newEmptyDepths: number[] = [];

    const advanceWs = () => {
      let wsPos = pos;
      let wsCol = col + pendingSpaces;
      while (wsPos < line.length) {
        const c = line.charCodeAt(wsPos);
        if (c === 32) {
          wsCol += 1;
          wsPos += 1;
        } else if (c === 9) {
          wsCol += 4 - (wsCol % 4);
          wsPos += 1;
        } else {
          break;
        }
      }
      return { wsPos, wsCol, cols: wsCol - col };
    };

    const consumeColumns = (target: number): boolean => {
      let rem = target;
      let curPos = pos;
      let curCol = col;
      let curPending = pendingSpaces;
      if (curPending > 0) {
        const take = Math.min(curPending, rem);
        curPending -= take;
        curCol += take;
        rem -= take;
      }
      while (rem > 0 && curPos < line.length) {
        const c = line.charCodeAt(curPos);
        if (c === 32) {
          curPos += 1;
          curCol += 1;
          rem -= 1;
        } else if (c === 9) {
          const step = 4 - (curCol % 4);
          curPos += 1;
          if (step <= rem) {
            curCol += step;
            rem -= step;
          } else {
            curCol += rem;
            curPending = step - rem;
            rem = 0;
          }
        } else {
          return false;
        }
      }
      if (rem > 0) return false;
      pos = curPos;
      col = curCol;
      pendingSpaces = curPending;
      return true;
    };

    if (openHtmlBlock !== null) {
      let matched = true;
      for (let si = 0; si < openHtmlBlock.path.length; si++) {
        const seg = openHtmlBlock.path[si]!;
        if (seg.kind === "li") {
          const wsPeek = advanceWs();
          if (wsPeek.wsPos >= line.length) {
            if (si > openHtmlBlock.lastQuoteIndex) break;
            matched = false;
            break;
          }
          const need = seg.contentCol - (col - levelOriginCol);
          if (need <= 0 || !consumeColumns(need)) {
            matched = false;
            break;
          }
        } else {
          const ws = advanceWs();
          if (ws.cols >= 4 || ws.wsPos >= line.length || line.charCodeAt(ws.wsPos) !== 62) {
            matched = false;
            break;
          }
          quoteDepth += 1;
          pos = ws.wsPos + 1;
          col = ws.wsCol + 1;
          pendingSpaces = 0;
          if (pos < line.length && line.charCodeAt(pos) === 32) {
            pos += 1;
            col += 1;
          } else if (pos < line.length && line.charCodeAt(pos) === 9) {
            const step = 4 - (col % 4);
            pos += 1;
            col += 1;
            pendingSpaces = step - 1;
          }
          levelOriginCol = col;
        }
      }
      const htmlWs = matched ? advanceWs() : null;
      const isHtmlBlank = htmlWs !== null && htmlWs.wsPos >= line.length;
      if (matched && !(openHtmlBlock.type >= 6 && isHtmlBlank)) {
        openHtmlBlock.lastLineEnd = lineEnd;
        if (openHtmlBlock.type <= 5 && htmlBlockLineCloses(openHtmlBlock.type, line.slice(pos))) {
          htmlBlockSpans.push({ start: openHtmlBlock.startOffset, end: lineEnd });
          openHtmlBlock = null;
        }
        while (liIdx < listItems.length && listItems[liIdx]!.start <= lineEnd) liIdx += 1;
        prefixEnds[idx] = pos;
        paragraphBreaks[idx] = true;
        blanks[idx] = isHtmlBlank;
        prevPath = [];
        prevWasBreak = true;
        pendingEmptyDepths = [];
        continue;
      }
      htmlBlockSpans.push({
        start: openHtmlBlock.startOffset,
        end: openHtmlBlock.lastLineEnd,
      });
      openHtmlBlock = null;
      pos = 0;
      col = 0;
      pendingSpaces = 0;
      quoteDepth = 0;
      levelOriginCol = 0;
    }

    if (isBlocked) {
      flushParagraph(idx - 1);
      let bBlank = false;
      const bMatchedLists: number[] = [];
      while (true) {
        const wsPeek = advanceWs();
        if (wsPeek.wsPos >= line.length) {
          bBlank = true;
          break;
        }
        const stack = activeListsByQuote[quoteDepth];
        if (stack !== undefined && stack.length > 0) {
          const availCols = col - levelOriginCol + wsPeek.cols;
          let popped = false;
          while (stack.length > 0 && stack.at(-1)!.contentCol > availCols) {
            stack.pop();
            popped = true;
          }
          if (popped) pruneListsDeeperThan(quoteDepth);
          const top = stack.at(-1);
          if (top !== undefined && top.startLine < idx) {
            const need = top.contentCol - (col - levelOriginCol);
            if (need > 0 && consumeColumns(need)) {
              for (const entry of stack) {
                if (entry.startLine < idx) entry.emptyMarker = false;
              }
            }
          }
          bMatchedLists[quoteDepth] = stack.length;
        } else {
          bMatchedLists[quoteDepth] = 0;
        }

        const wsAfter = advanceWs();
        if (wsAfter.wsPos >= line.length) {
          bBlank = true;
          break;
        }
        if (wsAfter.cols < 4 && line.charCodeAt(wsAfter.wsPos) === 62) {
          quoteDepth += 1;
          pos = wsAfter.wsPos + 1;
          col = wsAfter.wsCol + 1;
          pendingSpaces = 0;
          if (pos < line.length && line.charCodeAt(pos) === 32) {
            pos += 1;
            col += 1;
          } else if (pos < line.length && line.charCodeAt(pos) === 9) {
            const step = 4 - (col % 4);
            pos += 1;
            col += 1;
            pendingSpaces = step - 1;
          }
          levelOriginCol = col;
          continue;
        }
        break;
      }

      pruneListsDeeperThan(quoteDepth);
      const bTrimLimit = bBlank ? quoteDepth : quoteDepth + 1;
      for (let d = 0; d < bTrimLimit && d < activeListsByQuote.length; d++) {
        const keep = bMatchedLists[d] ?? 0;
        const stack = activeListsByQuote[d]!;
        if (stack.length > keep) {
          while (stack.length > keep) stack.pop();
          pruneListsDeeperThan(d);
          break;
        }
      }
      pendingEmptyDepths = [];
      prefixEnds[idx] = 0;
      paragraphBreaks[idx] = true;
      blanks[idx] = false;
      prevPath = [];
      prevWasBreak = true;
      continue;
    }

    // Match the longest prefix of the open paragraph's container stack (handles empty-<li>
    // ref-def continuations, nested list+blockquote tabs, and distinguishes lazy vs diverged `>`).
    if (!prevWasBreak && prevPath.length > 0) {
      for (const seg of prevPath) {
        if (seg.kind === "li") {
          const need = seg.contentCol - (col - levelOriginCol);
          if (need <= 0 || !consumeColumns(need)) break;
          appliedIndentAtDepth = quoteDepth;
          curPath.push(seg);
          matchedListsAtCurQuote += 1;
        } else {
          const ws = advanceWs();
          if (ws.cols >= 4 || ws.wsPos >= line.length || line.charCodeAt(ws.wsPos) !== 62) break;
          quoteDepth += 1;
          pos = ws.wsPos + 1;
          col = ws.wsCol + 1;
          pendingSpaces = 0;
          if (pos < line.length && line.charCodeAt(pos) === 32) {
            pos += 1;
            col += 1;
          } else if (pos < line.length && line.charCodeAt(pos) === 9) {
            const step = 4 - (col % 4);
            pos += 1;
            col += 1;
            pendingSpaces = step - 1;
          }
          levelOriginCol = col;
          curPath.push(seg);
          matchedListsAtCurQuote = 0;
        }
      }
    }

    while (pos < line.length) {
      if ((prevWasBreak || diverged) && appliedIndentAtDepth < quoteDepth) {
        appliedIndentAtDepth = quoteDepth;
        const stack = activeListsByQuote[quoteDepth];
        if (stack !== undefined && stack.length > 0) {
          const wsPeek = advanceWs();
          const availCols = col - levelOriginCol + wsPeek.cols;
          const isLineBlankHere = wsPeek.wsPos >= line.length;
          if (!isLineBlankHere) {
            let poppedAny = false;
            while (stack.length > 0 && stack.at(-1)!.contentCol > availCols) {
              stack.pop();
              poppedAny = true;
            }
            if (poppedAny) pruneListsDeeperThan(quoteDepth);
            const top = stack.at(-1);
            if (top !== undefined && top.startLine < idx) {
              const need = top.contentCol - (col - levelOriginCol);
              if (need > 0 && consumeColumns(need)) {
                for (const entry of stack) {
                  if (entry.startLine < idx) {
                    entry.emptyMarker = false;
                    curPath.push({ kind: "li", contentCol: entry.contentCol });
                    matchedListsAtCurQuote += 1;
                  }
                }
                continue;
              }
            }
          }
        }
      }

      const ws = advanceWs();
      if (ws.wsPos >= line.length) break;
      const p = ws.wsPos;

      // Consume Words-confirmed `<li>` starting at this exact offset (handles `-`, `*`, `+`, `1.`, `2.`, `10.`, etc.).
      const nextLi =
        liIdx < listItems.length && listItems[liIdx]!.start <= lineEnd
          ? listItems[liIdx]!
          : undefined;
      if (nextLi !== undefined && nextLi.start === lineStart + p) {
        let markerEnd = p;
        const ch = line[p]!;
        if (ch === "-" || ch === "*" || ch === "+") {
          markerEnd = p + 1;
        } else if (ch >= "0" && ch <= "9") {
          let d = p;
          while (d < line.length && d - p < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
          if (line[d] === "." || line[d] === ")") markerEnd = d + 1;
        }
        if (markerEnd > p) {
          const markerEndCol = ws.wsCol + (markerEnd - p);
          let afterPos = markerEnd;
          let afterCol = markerEndCol;
          while (afterPos < line.length) {
            const c = line.charCodeAt(afterPos);
            if (c === 32) {
              afterCol += 1;
              afterPos += 1;
            } else if (c === 9) {
              afterCol += 4 - (afterCol % 4);
              afterPos += 1;
            } else {
              break;
            }
          }
          const afterCols = afterCol - markerEndCol;
          const emptyMarker = afterPos >= line.length;
          let contentAbsCol: number;
          if (emptyMarker || afterCols >= 5) {
            contentAbsCol = markerEndCol + 1;
            pos = markerEnd;
            col = markerEndCol;
            pendingSpaces = 0;
            if (pos < line.length && line.charCodeAt(pos) === 32) {
              pos += 1;
              col += 1;
            } else if (pos < line.length && line.charCodeAt(pos) === 9) {
              const step = 4 - (col % 4);
              pos += 1;
              col += 1;
              pendingSpaces = step - 1;
            }
          } else {
            contentAbsCol = afterCol;
            pos = afterPos;
            col = afterCol;
            pendingSpaces = 0;
          }
          const contentCol = contentAbsCol - levelOriginCol;
          while (activeListsByQuote.length <= quoteDepth) activeListsByQuote.push([]);
          const stack = activeListsByQuote[quoteDepth]!;
          while (stack.length > matchedListsAtCurQuote) stack.pop();
          pruneListsDeeperThan(quoteDepth);
          stack.push({
            contentCol,
            startLine: idx,
            emptyMarker,
          });
          if (emptyMarker) newEmptyDepths.push(quoteDepth);
          curPath.push({ kind: "li", contentCol });
          matchedListsAtCurQuote += 1;
          appliedIndentAtDepth = quoteDepth;
          liIdx += 1;
          diverged = true;
          continue;
        }
      }

      if (ws.cols < 4 && line.charCodeAt(p) === 62) {
        // Opening a diverged `>` closes any unmatched lists at the current depth and all deeper lists
        // attached to them before entering the new blockquote level.
        const curStack = activeListsByQuote[quoteDepth];
        if (curStack !== undefined && curStack.length > matchedListsAtCurQuote) {
          while (curStack.length > matchedListsAtCurQuote) curStack.pop();
          pruneListsDeeperThan(quoteDepth);
        }
        quoteDepth += 1;
        pos = p + 1;
        col = ws.wsCol + 1;
        pendingSpaces = 0;
        if (pos < line.length && line.charCodeAt(pos) === 32) {
          pos += 1;
          col += 1;
        } else if (pos < line.length && line.charCodeAt(pos) === 9) {
          const step = 4 - (col % 4);
          pos += 1;
          col += 1;
          pendingSpaces = step - 1;
        }
        levelOriginCol = col;
        curPath.push({ kind: "q" });
        matchedListsAtCurQuote = 0;
        diverged = true;
        continue;
      }

      break;
    }

    prefixEnds[idx] = pos;
    const contentWs = advanceWs();
    const isBlank = contentWs.wsPos >= line.length;
    blanks[idx] = isBlank;

    let isLeafBreak = false;
    let isSetextCandidate = false;
    let setextCanBeHr = false;
    let startedHtmlBlockType = 0;
    let startedHtmlCp = 0;
    if (!isBlank && contentWs.cols < 4) {
      const cp = contentWs.wsPos;
      const ch = line[cp]!;
      if (ch === "#") {
        let h = cp;
        while (h < line.length && h - cp < 6 && line[h] === "#") h += 1;
        if (h === line.length || isSpaceOrTab(line.charCodeAt(h))) isLeafBreak = true;
      } else if (ch === "=" || ch === "-") {
        let runEnd = cp;
        while (runEnd < line.length && line[runEnd] === ch) runEnd += 1;
        let tail = runEnd;
        while (tail < line.length && isSpaceOrTab(line.charCodeAt(tail))) tail += 1;
        if (tail === line.length) {
          if (paraStart >= 0 && !diverged && curPath.length === prevPath.length) {
            isSetextCandidate = true;
            setextCanBeHr = ch === "-" && runEnd - cp >= 3;
          } else if (ch === "-" && runEnd - cp >= 3) {
            isLeafBreak = true;
          }
        } else if (ch === "-") {
          let count = 0;
          let ok = true;
          for (let k = cp; k < line.length; k++) {
            if (line[k] === "-") count += 1;
            else if (!isSpaceOrTab(line.charCodeAt(k))) {
              ok = false;
              break;
            }
          }
          if (ok && count >= 3) isLeafBreak = true;
        }
      } else if (ch === "*" || ch === "_") {
        let count = 0;
        let ok = true;
        for (let k = cp; k < line.length; k++) {
          if (line[k] === ch) count += 1;
          else if (!isSpaceOrTab(line.charCodeAt(k))) {
            ok = false;
            break;
          }
        }
        if (ok && count >= 3) isLeafBreak = true;
      } else if (ch === "<") {
        startedHtmlBlockType = matchHtmlBlockStart(line, cp, paraStart < 0 || diverged);
        if (startedHtmlBlockType > 0) {
          startedHtmlCp = cp;
          isLeafBreak = true;
        }
      }
    }

    let pseudoSetextPara = false;
    if (isSetextCandidate) {
      // CommonMark §4.3/§4.7: strip leading link reference definitions before testing Setext;
      // if nothing remains, `---` becomes a thematic break while `=`/`===`/`-`/`--` starts a paragraph.
      const remainingStart = flushParagraph(idx - 1);
      if (remainingStart <= idx - 1 || setextCanBeHr) {
        isLeafBreak = true;
      } else {
        pseudoSetextPara = true;
      }
    }

    const breaks =
      idx === 0 || prevWasBreak || isBlank || diverged || isLeafBreak || pseudoSetextPara;
    paragraphBreaks[idx] = breaks;
    // Trim open list stacks along `curPath`: non-blank breaks trim up through `quoteDepth`, while
    // blank lines trim only outer depths `< quoteDepth` (closing lists interrupted by a bare `>`).
    if (isBlank || breaks) {
      pruneListsDeeperThan(quoteDepth);
      const keepListsByDepth: number[] = [];
      let d = 0;
      for (const seg of curPath) {
        if (seg.kind === "q") d += 1;
        else keepListsByDepth[d] = (keepListsByDepth[d] ?? 0) + 1;
      }
      const trimLimit = isBlank ? quoteDepth : quoteDepth + 1;
      for (let q = 0; q < trimLimit && q < activeListsByQuote.length; q++) {
        const keep = keepListsByDepth[q] ?? 0;
        const stack = activeListsByQuote[q]!;
        if (stack.length > keep) {
          while (stack.length > keep) stack.pop();
          pruneListsDeeperThan(q);
          break;
        }
      }
    }
    if (isBlank) {
      flushParagraph(idx - 1);
      for (const depth of pendingEmptyDepths) {
        const stack = activeListsByQuote[depth];
        if (stack !== undefined) {
          let popped = false;
          while (stack.length > 0 && stack.at(-1)!.emptyMarker && stack.at(-1)!.startLine < idx) {
            stack.pop();
            popped = true;
          }
          if (popped) pruneListsDeeperThan(depth);
        }
      }
      prevPath = [];
      prevWasBreak = true;
    } else if (breaks) {
      flushParagraph(idx - 1);
      prevPath = curPath;
      prevWasBreak = isLeafBreak;
      if (!isLeafBreak) paraStart = idx;
      if (startedHtmlBlockType > 0) {
        const htmlStartOffset = lineStart + prefixEnds[idx]!;
        if (
          startedHtmlBlockType <= 5 &&
          htmlBlockLineCloses(startedHtmlBlockType, line.slice(startedHtmlCp))
        ) {
          htmlBlockSpans.push({ start: htmlStartOffset, end: lineEnd });
        } else {
          let lastQuoteIndex = -1;
          for (let si = curPath.length - 1; si >= 0; si--) {
            if (curPath[si]!.kind === "q") {
              lastQuoteIndex = si;
              break;
            }
          }
          openHtmlBlock = {
            type: startedHtmlBlockType,
            path: curPath,
            lastQuoteIndex,
            startOffset: htmlStartOffset,
            lastLineEnd: lineEnd,
          };
          prevPath = [];
        }
      }
    } else {
      prevWasBreak = false;
    }
    pendingEmptyDepths = newEmptyDepths;
  }
  if (openHtmlBlock !== null) {
    htmlBlockSpans.push({
      start: openHtmlBlock.startOffset,
      end: openHtmlBlock.lastLineEnd,
    });
  }
  flushParagraph(n - 1);

  return { prefixEnds, paragraphBreaks, blanks, refDefSpans, htmlBlockSpans };
}

function stripLeadingSpacesAndTabs(text: string): string {
  let i = 0;
  while (i < text.length && isSpaceOrTab(text.charCodeAt(i))) i += 1;
  return text.slice(i);
}

/**
 * O(N) pre-scan mapping each backtick run's start offset to the end offset of the next run of the
 * same length within the same paragraph. Also records secondary opener slots at `start + 1`
 * (length `ticks - 1`) when a multi-backtick run is preceded by an odd number of backslashes
 * (e.g. `\\``code\``), without letting that escaped run falsely close an earlier code span.
 */
function computeNextBacktickClosers(
  text: string,
  startLine: number,
  lineContainers: LineContainers,
): Map<number, number> {
  const closers = new Map<number, number>();
  if (!text.includes("`")) return closers;
  const lastStartByTicks = new Map<number, number>();
  const pendingEscapedByTicks = new Map<number, number[]>();
  let curLine = startLine;
  let consecutiveBackslashes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      curLine += 1;
      if (lineContainers.paragraphBreaks[curLine] || isBlankLineAfterNewline(text, i)) {
        lastStartByTicks.clear();
        pendingEscapedByTicks.clear();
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
 * `openAngle` without crossing a paragraph break, skipping container continuation prefixes across
 * lines. Memoizes failed positions in `state.failedMask` so adversarial inputs stay strictly O(N).
 */
function findHtmlTagEnd(
  text: string,
  openAngle: number,
  openAngleLine: number,
  lineContainers: LineContainers,
  state: HtmlScanState,
): InlineHtmlMatch | null {
  const len = text.length;
  let i = openAngle + 1;
  let curLine = openAngleLine;
  if (i >= len) return null;
  const closing = text.charCodeAt(i) === 47;
  if (closing) i += 1;
  if (i >= len || !isAsciiLetter(text.charCodeAt(i))) return null;
  const tagNameStart = i;
  i += 1;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45) i += 1;
    else break;
  }
  const keepVerbatim = GFM_TAGFILTER_TAGS.has(text.slice(tagNameStart, i).toLowerCase());

  const skipTagWs = (): boolean => {
    let sawWs = false;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 32 || code === 9 || code === 12) {
        sawWs = true;
        i += 1;
      } else if (code === 10) {
        const nextLine = curLine + 1;
        if (lineContainers.paragraphBreaks[nextLine] || isBlankLineAfterNewline(text, i)) break;
        curLine = nextLine;
        sawWs = true;
        i = Math.min(len, i + 1 + (lineContainers.prefixEnds[curLine] ?? 0));
      } else {
        break;
      }
    }
    return sawWs;
  };

  if (closing) {
    skipTagWs();
    return i < len && text.charCodeAt(i) === 62 ? { end: i, keepVerbatim } : null;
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
    if (code === 62) return { end: i, keepVerbatim };
    if (code === 47) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 62) return { end: i + 1, keepVerbatim };
      break;
    }
    if (!sawWs || !isAttrNameStart(code)) break;
    if (state.failedMask !== null && (state.failedMask[i]! & 4) !== 0) break;
    attrPositions.push(i);

    i += 1;
    while (i < len && isAttrNameChar(text.charCodeAt(i))) i += 1;

    const afterName = i;
    const afterNameLine = curLine;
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
          if (c === 10) {
            curLine += 1;
            if (lineContainers.paragraphBreaks[curLine] || isBlankLineAfterNewline(text, i)) break;
            i += 1;
            continue;
          }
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
          return null;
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
      curLine = afterNameLine;
    }
  }
  markFailedAttrs();
  return null;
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

function appendHiddenNewlinesToProjection(builder: ProjectionBuilder, count: number): void {
  if (count <= 0) return;
  builder.source += "\n".repeat(count);
  const pos = builder.searchable.length;
  for (let i = 0; i < count; i++) builder.lineStarts.push(pos);
}

/** Appends raw HTML text (e.g. GFM tagfiltered tags), decoding HTML entities without Markdown escapes. */
function appendHtmlDecodedText(builder: ProjectionBuilder, text: string): void {
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n") {
      builder.source += "\n";
      builder.searchable += "\n";
      builder.lineStarts.push(builder.searchable.length);
      i += 1;
      continue;
    }
    if (ch === "&") {
      HTML_ENTITY.lastIndex = i;
      const entity = HTML_ENTITY.exec(text);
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

/** Linear inline prose pass over text outside Words-parsed code blocks, links, images, and comments. */
function appendInlineProse(
  builder: ProjectionBuilder,
  chunk: string,
  chunkStartOffset: number,
  startLine: number,
  lineContainers: LineContainers,
): void {
  const backtickClosers = computeNextBacktickClosers(chunk, startLine, lineContainers);
  const htmlState = createHtmlScanState(startLine);
  const htmlBlocks = lineContainers.htmlBlockSpans;
  let hbIdx = 0;
  let curLine = startLine;
  let i = 0;

  while (i < chunk.length) {
    const abs = chunkStartOffset + i;
    while (hbIdx < htmlBlocks.length && htmlBlocks[hbIdx]!.end <= abs) hbIdx += 1;
    const curHb = htmlBlocks[hbIdx];
    const inHtmlBlock = curHb !== undefined && curHb.start <= abs && curHb.end > abs;
    const ch = chunk[i]!;

    if (ch === "\n") {
      builder.source += "\n";
      builder.searchable += "\n";
      builder.lineStarts.push(builder.searchable.length);
      curLine += 1;
      i += 1;
      continue;
    }

    if (ch === "`" && !inHtmlBlock) {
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
            curLine += 1;
            builder.searchable += " ";
            builder.lineStarts.push(builder.searchable.length);
            const prefixEnd = lineContainers.prefixEnds[curLine] ?? 0;
            builder.searchable += stripLeadingSpacesAndTabs(codeLines[k]!.slice(prefixEnd));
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
      const match = findInlineHtmlEnd(chunk, i, curLine, lineContainers, htmlState);
      if (match !== null) {
        const nlCount = countNewlines(chunk, i, match.end + 1);
        if (match.keepVerbatim) {
          appendHtmlDecodedText(builder, chunk.slice(i, match.end + 1));
        } else if (nlCount > 0) {
          appendHiddenNewlinesToProjection(builder, nlCount);
        }
        curLine += nlCount;
        i = match.end + 1;
        continue;
      }
    }

    if (
      !inHtmlBlock &&
      ch === "\\" &&
      i + 1 < chunk.length &&
      ESCAPABLE_PUNCTUATION.test(chunk[i + 1]!)
    ) {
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

function scanFootnoteDefBody(
  lines: readonly string[],
  startLine: number,
  cand: NonNullable<ReturnType<typeof scanFootnoteDefCandidate>>,
  firstBodyLine: string,
  firstStartCol: number,
  options: {
    readonly isOffsetBlocked?: (offset: number) => boolean;
    readonly lineStarts?: readonly number[];
    readonly onContinuationLine?: (text: string) => void;
  },
): number {
  let endLine = startLine;
  let sawBlank = false;
  let openFence: ReturnType<typeof matchFenceDelimiter> = null;
  let openHtmlType = 0;
  let inOpenParagraph = false;

  if (!isBlankLine(firstBodyLine)) {
    const firstCols = leadingColumns(firstBodyLine, firstStartCol);
    if (firstCols < 4) {
      const firstNonWs = skipLineWhitespace(firstBodyLine, 0);
      openFence = matchFenceDelimiter(firstBodyLine.slice(firstNonWs));
      if (openFence === null) {
        const htmlType = matchHtmlBlockStart(firstBodyLine, firstNonWs, true);
        if (htmlType > 0) {
          openHtmlType =
            htmlType <= 5 && htmlBlockLineCloses(htmlType, firstBodyLine.slice(firstNonWs))
              ? 0
              : htmlType;
        } else if (!isFootnoteLeafBreak(firstBodyLine, firstStartCol, false)) {
          inOpenParagraph = true;
        }
      }
    }
  }

  for (let k = startLine + 1; k < lines.length; k++) {
    if (options.isOffsetBlocked !== undefined && options.lineStarts !== undefined) {
      if (options.isOffsetBlocked(options.lineStarts[k]!)) break;
    }
    const stripped = stripExactContainerPrefix(lines[k]!, cand.quoteDepth, cand.listIndent);
    if (stripped === null) break;
    if (openFence !== null) {
      const dedented =
        leadingColumns(stripped.rest, stripped.startCol) >= 4
          ? stripLeadingColumns(stripped.rest, 4, stripped.startCol)
          : stripped;
      options.onContinuationLine?.(dedented.rest);
      endLine = k;
      if (isFenceCloseDelimiter(dedented.rest, openFence.char, openFence.length)) {
        openFence = null;
      }
      inOpenParagraph = false;
      continue;
    }
    if (openHtmlType > 0) {
      if (isBlankLine(stripped.rest)) {
        if (openHtmlType >= 6) {
          openHtmlType = 0;
          sawBlank = true;
        } else {
          endLine = k;
        }
        options.onContinuationLine?.("");
        inOpenParagraph = false;
        continue;
      }
      if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
        const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
        options.onContinuationLine?.(dedented.rest);
        endLine = k;
        if (openHtmlType <= 5 && htmlBlockLineCloses(openHtmlType, dedented.rest)) {
          openHtmlType = 0;
        }
        inOpenParagraph = false;
        continue;
      }
      break;
    }
    if (isBlankLine(stripped.rest)) {
      sawBlank = true;
      inOpenParagraph = false;
      options.onContinuationLine?.("");
      continue;
    }
    if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
      sawBlank = false;
      const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
      options.onContinuationLine?.(dedented.rest);
      endLine = k;
      const dedCols = leadingColumns(dedented.rest, dedented.startCol);
      if (dedCols >= 4) {
        inOpenParagraph = false;
      } else {
        const firstNonWs = skipLineWhitespace(dedented.rest, 0);
        openFence = matchFenceDelimiter(dedented.rest.slice(firstNonWs));
        if (openFence !== null) {
          inOpenParagraph = false;
        } else {
          const htmlType = matchHtmlBlockStart(dedented.rest, firstNonWs, !inOpenParagraph);
          if (htmlType > 0) {
            openHtmlType =
              htmlType <= 5 && htmlBlockLineCloses(htmlType, dedented.rest.slice(firstNonWs))
                ? 0
                : htmlType;
            inOpenParagraph = false;
          } else if (isFootnoteLeafBreak(dedented.rest, dedented.startCol, inOpenParagraph)) {
            inOpenParagraph = false;
          } else {
            inOpenParagraph = true;
          }
        }
      }
      continue;
    }
    if (!sawBlank && inOpenParagraph && !isFootnoteBlockBreak(stripped.rest, stripped.startCol)) {
      options.onContinuationLine?.(stripped.rest);
      endLine = k;
      continue;
    }
    break;
  }

  return endLine;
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

    const afterColon = line.slice(cand.afterColonOffset);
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
    const endLine = scanFootnoteDefBody(lines, i, cand, firstBodyLine, firstStartCol, {
      isOffsetBlocked,
      lineStarts,
    });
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

function mergeOffsetRanges(
  ranges: readonly SelectionOffsetRange[],
): readonly SelectionOffsetRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of sorted) {
    const prev = merged.at(-1);
    if (prev !== undefined && range.start <= prev.end) {
      if (range.end > prev.end) prev.end = range.end;
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

function lineIndexAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Finds where `wordsHast`'s `matchSpecialHtmlTokenEnd` stops an unclosed `<!--` inside `[start, limit)`:
 * at the first post-prefix `>` (inclusive) or first post-prefix non-tagfiltered `<` (exclusive),
 * skipping container prefixes (`> `) stripped by Words and repeated `<!--` tokens.
 */
function findUnclosedCommentEndInHtmlBlock(
  normalized: string,
  start: number,
  limit: number,
  lines: readonly string[],
  lineStarts: readonly number[],
  prefixEnds: readonly number[],
): number {
  const scanStart = start + 4;
  if (scanStart >= limit) return limit;
  const startLine = lineIndexAtOffset(lineStarts, scanStart);
  for (let lineIdx = startLine; lineIdx < lines.length; lineIdx++) {
    const lineStart = lineStarts[lineIdx]!;
    if (lineStart >= limit) break;
    const lineEnd = Math.min(limit, lineStart + lines[lineIdx]!.length);
    const contentStart = Math.max(lineStart + (prefixEnds[lineIdx] ?? 0), scanStart);
    for (let p = contentStart; p < lineEnd; p++) {
      const c = normalized.charCodeAt(p);
      if (c === 62) return p + 1;
      if (c === 60) {
        if (normalized.startsWith("<!--", p)) {
          p += 3;
          continue;
        }
        if (isGfmTagfilteredStart(normalized, p)) continue;
        return p;
      }
    }
  }
  return limit;
}

function clampCommentsToHtmlBlocks(
  normalized: string,
  comments: readonly SelectionOffsetRange[],
  htmlBlocks: readonly SelectionOffsetRange[],
  lines: readonly string[],
  lineStarts: readonly number[],
  prefixEnds: readonly number[],
): readonly SelectionOffsetRange[] {
  if (comments.length === 0 || htmlBlocks.length === 0) return comments;
  const clamped: SelectionOffsetRange[] = [];
  let hitUnclosed = false;
  let lastCommentEnd = 0;
  let hbIdx = 0;
  for (const comment of comments) {
    const isUnclosed = comment.end === normalized.length && !normalized.endsWith("-->");
    let end = comment.end;
    if (isUnclosed) {
      hitUnclosed = true;
      while (hbIdx < htmlBlocks.length && htmlBlocks[hbIdx]!.end <= comment.start) hbIdx += 1;
      const hb = htmlBlocks[hbIdx];
      if (hb !== undefined && hb.start <= comment.start && hb.end > comment.start) {
        end = findUnclosedCommentEndInHtmlBlock(
          normalized,
          comment.start,
          Math.min(end, hb.end),
          lines,
          lineStarts,
          prefixEnds,
        );
      }
    }
    clamped.push({ start: comment.start, end });
    lastCommentEnd = end;
  }
  if (hitUnclosed) {
    let nextOpener = normalized.indexOf("<!--", lastCommentEnd);
    for (let k = hbIdx; k < htmlBlocks.length && nextOpener >= 0; k++) {
      const hb = htmlBlocks[k]!;
      if (hb.end <= lastCommentEnd) continue;
      while (
        nextOpener >= 0 &&
        (nextOpener < Math.max(hb.start, lastCommentEnd) ||
          normalized.startsWith("<!-->", nextOpener) ||
          normalized.startsWith("<!--->", nextOpener))
      ) {
        nextOpener = normalized.indexOf("<!--", nextOpener + 4);
      }
      if (nextOpener >= 0 && nextOpener < hb.end) {
        const end = findUnclosedCommentEndInHtmlBlock(
          normalized,
          nextOpener,
          hb.end,
          lines,
          lineStarts,
          prefixEnds,
        );
        clamped.push({ start: nextOpener, end });
        lastCommentEnd = end;
        nextOpener = normalized.indexOf("<!--", end);
        if (end < hb.end) k -= 1;
      }
    }
  }
  return clamped;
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
  const rawComments = normalized.includes("<!--") ? markdownHtmlComments(normalized) : [];

  const definedRefLabels = new Set<string>();
  if (options.referenceDefinitions.length > 0 && normalized.includes("]:")) {
    for (const def of options.referenceDefinitions) {
      const sep = def.indexOf("]: <");
      if (def.startsWith("[") && sep > 1) {
        definedRefLabels.add(normalizeRefLabel(def.slice(1, sep)));
      }
    }
  }
  const lineContainers = computeLineContainers(
    lines,
    lineStarts,
    structure.listItems,
    structure.codeBlocks,
    definedRefLabels,
  );
  const comments = clampCommentsToHtmlBlocks(
    normalized,
    rawComments,
    lineContainers.htmlBlockSpans,
    lines,
    lineStarts,
    lineContainers.prefixEnds,
  );
  const footnoteBlocked = mergeOffsetRanges([
    ...structure.codeBlocks,
    ...comments,
    ...lineContainers.htmlBlockSpans,
  ]);

  const spans: VerbatimSpan[] = [];
  for (const block of structure.codeBlocks) {
    spans.push({
      start: block.start,
      end: block.end,
      replacement: formatCodeBlockSpan(normalized, block),
    });
  }
  let linkLineIdx = 0;
  let linkImgIdx = 0;
  for (let linkIdx = 0; linkIdx < structure.links.length; linkIdx++) {
    const link = structure.links[linkIdx]!;
    while (linkLineIdx + 1 < lineStarts.length && lineStarts[linkLineIdx + 1]! <= link.start) {
      linkLineIdx += 1;
    }
    while (
      linkImgIdx < structure.images.length &&
      structure.images[linkImgIdx]!.end <= link.start
    ) {
      linkImgIdx += 1;
    }
    for (const span of hiddenSpansForLink(
      normalized,
      link.start,
      link.end,
      linkLineIdx,
      lineContainers,
      structure.images,
      linkImgIdx,
      structure.links,
      linkIdx + 1,
    )) {
      spans.push(span);
    }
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
      collapseSearchableNewlines: true,
    });
  }

  for (const span of lineContainers.refDefSpans) {
    spans.push(span);
  }

  if (options.stripFootnoteDefs && normalized.includes("[^")) {
    for (const span of collectFootnoteDefSpans(
      lines,
      lineStarts,
      structure.listIndents,
      footnoteBlocked,
    )) {
      spans.push(span);
    }
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const builder: ProjectionBuilder = { source: "", searchable: "", lineStarts: [0] };
  let cursor = 0;
  let spanLineIdx = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      while (spanLineIdx + 1 < lineStarts.length && lineStarts[spanLineIdx + 1]! <= cursor) {
        spanLineIdx += 1;
      }
      appendInlineProse(
        builder,
        normalized.slice(cursor, span.start),
        cursor,
        spanLineIdx,
        lineContainers,
      );
    }
    if (span.collapseSearchableNewlines) {
      appendHiddenNewlinesToProjection(builder, span.replacement.length);
    } else {
      appendVerbatimToProjection(builder, span.replacement);
    }
    cursor = span.end;
  }
  if (cursor < normalized.length) {
    while (spanLineIdx + 1 < lineStarts.length && lineStarts[spanLineIdx + 1]! <= cursor) {
      spanLineIdx += 1;
    }
    appendInlineProse(builder, normalized.slice(cursor), cursor, spanLineIdx, lineContainers);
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
  scanFootnoteDefBody(lines, defStartLine, cand, firstBodyLine, 0, {
    onContinuationLine: (text) => extracted.push(text),
  });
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
