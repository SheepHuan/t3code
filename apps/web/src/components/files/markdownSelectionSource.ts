import { decodeHTML } from "entities";

import {
  computeEnclosingListIndents,
  markdownHtmlComments,
  markdownReferenceDefinitions,
  scanFootnoteDefCandidate,
} from "~/markdown/wordsHast";

const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/y;
const HTML_TAG_START = /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])/y;
const HTML_ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const ESCAPABLE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

// CommonMark / cmark / Words cap nested parentheses inside link destinations.
const MAX_LINK_PAREN_DEPTH = 32;
const MAX_REF_LABEL_LENGTH = 999;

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

function stripBlockquotePrefix(
  line: string,
  initialCol = 0,
): { readonly depth: number; readonly rest: string; readonly startCol: number } {
  let rest = line;
  let startCol = initialCol;
  let depth = 0;
  while (rest.length > 0) {
    const cols = leadingColumns(rest, startCol);
    if (cols >= 4) break;
    let i = 0;
    while (i < rest.length && isSpaceOrTab(rest.charCodeAt(i))) i += 1;
    if (rest[i] !== ">") break;
    depth += 1;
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
  return { depth, rest, startCol };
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

function keepNewlines(text: string, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10) out += "\n";
  }
  return out;
}

/** Masks real HTML comments (as Words parses them) while keeping every `\n` at its original line. */
function maskHtmlComments(normalized: string): string {
  if (!normalized.includes("<!--")) return normalized;
  const ranges = markdownHtmlComments(normalized);
  if (ranges.length === 0) return normalized;
  let out = "";
  let from = 0;
  for (const { start, end } of ranges) {
    if (start > from) out += normalized.slice(from, start);
    out += keepNewlines(normalized, start, end);
    from = end;
  }
  if (from < normalized.length) out += normalized.slice(from);
  return out;
}

/** Linear CommonMark fence opener check (immune to regex backtracking and U+2028/U+2029). */
function matchFenceOpen(
  line: string,
  startCol = 0,
): { readonly char: "`" | "~"; readonly length: number } | null {
  if (leadingColumns(line, startCol) >= 4) return null;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  if (i >= line.length) return null;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let end = i;
  while (end < line.length && line[end] === ch) end += 1;
  const length = end - i;
  if (length < 3) return null;
  if (ch === "`" && line.indexOf("`", end) >= 0) return null;
  return { char: ch, length };
}

function isFenceClose(line: string, char: "`" | "~", minLength: number, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  if (i >= line.length || line[i] !== char) return false;
  const start = i;
  while (i < line.length && line[i] === char) i += 1;
  if (i - start < minLength) return false;
  while (i < line.length) {
    if (!isSpaceOrTab(line.charCodeAt(i))) return false;
    i += 1;
  }
  return true;
}

function isAtxHeading(line: string, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  let hashes = 0;
  while (i < line.length && line[i] === "#" && hashes <= 6) {
    hashes += 1;
    i += 1;
  }
  return hashes >= 1 && hashes <= 6 && (i === line.length || isSpaceOrTab(line.charCodeAt(i)));
}

function isThematicBreak(line: string, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  const marker = line[i];
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;
  let count = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === marker) count += 1;
    else if (!isSpaceOrTab(line.charCodeAt(i))) return false;
    i += 1;
  }
  return count >= 3;
}

function isListItemStart(line: string, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  const ch = line[i];
  if (ch === undefined) return false;
  if (ch === "-" || ch === "*" || ch === "+") {
    return i + 1 === line.length || isSpaceOrTab(line.charCodeAt(i + 1));
  }
  if (ch >= "0" && ch <= "9") {
    let d = i;
    while (d < line.length && d - i < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
    if (line[d] === "." || line[d] === ")") {
      return d + 1 === line.length || isSpaceOrTab(line.charCodeAt(d + 1));
    }
  }
  return false;
}

function stripListMarkerPrefix(
  line: string,
  startCol = 0,
): { readonly rest: string; readonly startCol: number; readonly width: number } | null {
  const indent = leadingColumns(line, startCol);
  if (indent >= 4) return null;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  const ch = line[i];
  let markerLen = 0;
  if (ch === "-" || ch === "*" || ch === "+") {
    markerLen = 1;
  } else if (ch !== undefined && ch >= "0" && ch <= "9") {
    let d = i;
    while (d < line.length && d - i < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
    if (line[d] === "." || line[d] === ")") markerLen = d - i + 1;
  }
  if (markerLen === 0) return null;
  const afterMarkerPos = i + markerLen;
  const afterMarkerCol = startCol + indent + markerLen;
  const afterRest = line.slice(afterMarkerPos);
  const spaceCols = leadingColumns(afterRest, afterMarkerCol);
  if (spaceCols === 0 && afterRest.length > 0) return null;
  const take = spaceCols <= 4 ? spaceCols : 1;
  const stripped = stripLeadingColumns(afterRest, take, afterMarkerCol);
  return {
    rest: stripped.rest,
    startCol: stripped.startCol,
    width: indent + markerLen + Math.max(1, take),
  };
}

function isFootnoteBlockBreak(line: string, startCol = 0): boolean {
  if (leadingColumns(line, startCol) >= 4) return false;
  let i = 0;
  while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i += 1;
  const ch = line[i];
  if (ch === undefined) return false;
  if (ch === ">") return true;
  if (
    isAtxHeading(line, startCol) ||
    isThematicBreak(line, startCol) ||
    isListItemStart(line, startCol)
  ) {
    return true;
  }
  if (matchFenceOpen(line, startCol) !== null) return true;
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

function isStandaloneTitleLine(line: string): boolean {
  if (leadingColumns(line) >= 4) return false;
  const start = skipLineWhitespace(line, 0);
  return scanTitleToLineEnd(line, start);
}

/**
 * Matches a CommonMark link reference definition header at the start of a line (0..3 spaces,
 * `[label]:`), returning its normalized label and offset after `]:`.
 */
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

/**
 * Consumes a valid CommonMark link reference definition starting at `lines[index]`, returning
 * the number of lines consumed (1–3) when both its label is confirmed by Words and this
 * occurrence carries a valid destination, or 0 otherwise.
 */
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
    if (nextLine !== undefined && isStandaloneTitleLine(nextLine)) {
      return destLineIndex - index + 2;
    }
    return destLineIndex - index + 1;
  }
  if (afterSpace > afterDest && scanTitleToLineEnd(destLine, afterSpace)) {
    return destLineIndex - index + 1;
  }
  return 0;
}

/** Collects valid link reference definition labels as Words parses them. */
function collectDefinedRefLabels(source: string): ReadonlySet<string> {
  if (!source.includes("]:")) return new Set();
  const labels = new Set<string>();
  for (const def of markdownReferenceDefinitions(source)) {
    const sep = def.indexOf("]: <");
    if (def.startsWith("[") && sep > 1) {
      labels.add(normalizeRefLabel(def.slice(1, sep)));
    }
  }
  return labels;
}

/**
 * O(N) pre-scan mapping each backtick run's start offset to the end offset of the next run of the
 * same length within the same paragraph. Also records secondary opener slots at `start + 1`
 * (length `ticks - 1`) when a multi-backtick run is preceded by an odd number of backslashes
 * (e.g. `\\``code\``), without letting that escaped run falsely close an earlier code span.
 */
function computeNextBacktickClosers(text: string): Map<number, number> {
  const closers = new Map<number, number>();
  if (!text.includes("`")) return closers;
  const lastStartByTicks = new Map<number, number>();
  const pendingEscapedByTicks = new Map<number, number[]>();
  let consecutiveBackslashes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10 && isBlankLineAfterNewline(text, i)) {
      lastStartByTicks.clear();
      pendingEscapedByTicks.clear();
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
    if (prevStart !== undefined) {
      closers.set(prevStart, runEnd);
    }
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

function skipOptionalLinkWhitespace(text: string, start: number): number {
  let i = start;
  let seenNewline = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
    } else if (ch === "\n" && !seenNewline && !isBlankLineAfterNewline(text, i)) {
      seenNewline = true;
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

/**
 * CommonMark-bounded inline link destination/title matcher starting at `openParen`.
 * Bounded by `MAX_LINK_PAREN_DEPTH`, whitespace rules, and blank-line stops so repeated unclosed
 * `](` sequences stay O(N) overall.
 */
function findLinkDestinationEnd(text: string, openParen: number): number {
  let i = skipOptionalLinkWhitespace(text, openParen + 1);
  if (i >= text.length) return -1;
  if (text[i] === ")") return i;

  if (text[i] === "<") {
    i += 1;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length && ESCAPABLE_PUNCTUATION.test(text[i + 1]!)) {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "<") return -1;
      if (ch === ">") {
        i += 1;
        break;
      }
      i += 1;
    }
    if (i > text.length || text[i - 1] !== ">") return -1;
  } else {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i]!;
      const code = text.charCodeAt(i);
      if (ch === "\\" && i + 1 < text.length && ESCAPABLE_PUNCTUATION.test(text[i + 1]!)) {
        i += 2;
        continue;
      }
      if (code <= 32) {
        if (depth !== 0) return -1;
        break;
      }
      if (ch === "(") {
        depth += 1;
        if (depth > MAX_LINK_PAREN_DEPTH) return -1;
      } else if (ch === ")") {
        if (depth === 0) return i;
        depth -= 1;
      }
      i += 1;
    }
    if (depth !== 0) return -1;
  }

  const afterDest = i;
  i = skipOptionalLinkWhitespace(text, afterDest);
  if (i >= text.length) return -1;
  if (text[i] === ")") return i;
  if (i === afterDest) return -1;

  // Optional title: `"..."`, `'...'`, or `(...)`.
  const opener = text[i]!;
  if (opener !== '"' && opener !== "'" && opener !== "(") return -1;
  const closer = opener === "(" ? ")" : opener;
  i += 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE_PUNCTUATION.test(text[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) return -1;
    if (opener === "(" && ch === "(") return -1;
    if (ch === closer) {
      i += 1;
      break;
    }
    i += 1;
  }
  if (i > text.length || text[i - 1] !== closer) return -1;
  i = skipOptionalLinkWhitespace(text, i);
  return text[i] === ")" ? i : -1;
}

/** O(N) pre-scan matching `[` to `]` within each paragraph, skipping escapes, code spans, and link destinations. */
function computeBracketClosers(
  text: string,
  backtickClosers: ReadonlyMap<number, number>,
): Map<number, number> {
  const closers = new Map<number, number>();
  if (!text.includes("[")) return closers;
  const stack: number[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE_PUNCTUATION.test(text[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) {
      stack.length = 0;
      i += 1;
      continue;
    }
    if (ch === "`") {
      const closeEnd = backtickClosers.get(i);
      if (closeEnd !== undefined) {
        i = closeEnd;
        continue;
      }
      while (i < text.length && text.charCodeAt(i) === 96) i += 1;
      continue;
    }
    if (ch === "[") {
      stack.push(i);
    } else if (ch === "]") {
      if (stack.length > 0) closers.set(stack.pop()!, i);
      if (text[i + 1] === "(") {
        const destEnd = findLinkDestinationEnd(text, i + 1);
        if (destEnd >= 0) {
          i = destEnd + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return closers;
}

/**
 * Finds the closing `>` of an HTML tag without crossing a blank line.
 * Tracks failed `(index, quoteState)` visits in `failedMask` so repeated unclosed tags remain O(N).
 */
function findHtmlTagEnd(
  text: string,
  openAngle: number,
  failedMask: { value: Uint8Array | null },
): number {
  let i = openAngle + 1;
  let quote: 0 | 1 | 2 = 0;
  const visited: number[] = [];
  while (i < text.length) {
    const bit = 1 << quote;
    if (failedMask.value !== null && (failedMask.value[i]! & bit) !== 0) break;
    visited.push((i << 2) | quote);
    const ch = text[i]!;
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) break;
    if (quote !== 0) {
      if ((quote === 1 && ch === '"') || (quote === 2 && ch === "'")) quote = 0;
    } else if (ch === '"') {
      quote = 1;
    } else if (ch === "'") {
      quote = 2;
    } else if (ch === ">") {
      return i;
    }
    i += 1;
  }
  failedMask.value ??= new Uint8Array(text.length);
  for (const packed of visited) {
    failedMask.value[packed >>> 2]! |= 1 << (packed & 3);
  }
  return -1;
}

function stripInlineHiddenMarkdown(chunk: string, definedRefLabels: ReadonlySet<string>): string {
  const backtickClosers = computeNextBacktickClosers(chunk);
  const bracketClosers = computeBracketClosers(chunk, backtickClosers);
  const failedHtmlMask: { value: Uint8Array | null } = { value: null };
  let noCommentCloseAfter = Number.POSITIVE_INFINITY;
  let out = "";
  let i = 0;

  while (i < chunk.length) {
    const ch = chunk[i]!;

    // Inline code spans render literally (no entity decoding or link stripping).
    if (ch === "`") {
      const closeEnd = backtickClosers.get(i);
      if (closeEnd !== undefined) {
        out += chunk.slice(i, closeEnd);
        i = closeEnd;
      } else {
        let runEnd = i + 1;
        while (runEnd < chunk.length && chunk.charCodeAt(runEnd) === 96) runEnd += 1;
        out += chunk.slice(i, runEnd);
        i = runEnd;
      }
      continue;
    }

    // Inline HTML comments render nothing.
    if (ch === "<" && i < noCommentCloseAfter && chunk.startsWith("<!--", i)) {
      const close = chunk.indexOf("-->", i + 4);
      if (close >= 0) {
        out += keepNewlines(chunk, i, close + 3);
        i = close + 3;
        continue;
      }
      noCommentCloseAfter = i;
    }

    // Autolinks stay visible; raw HTML tags strip hidden attributes while preserving line breaks.
    if (ch === "<") {
      AUTOLINK.lastIndex = i;
      const auto = AUTOLINK.exec(chunk);
      if (auto) {
        out += auto[1]!;
        i = AUTOLINK.lastIndex;
        continue;
      }
      HTML_TAG_START.lastIndex = i;
      if (HTML_TAG_START.test(chunk)) {
        const end = findHtmlTagEnd(chunk, i, failedHtmlMask);
        if (end >= 0) {
          out += keepNewlines(chunk, i, end + 1);
          i = end + 1;
          continue;
        }
      }
    }

    // Images (`![alt](url)` or defined `![alt][ref]`) do not produce selectable text nodes.
    if (ch === "!" && chunk[i + 1] === "[") {
      const labelEnd = bracketClosers.get(i + 1);
      if (labelEnd !== undefined) {
        if (chunk[labelEnd + 1] === "(") {
          const destEnd = findLinkDestinationEnd(chunk, labelEnd + 1);
          if (destEnd >= 0) {
            out += keepNewlines(chunk, i, destEnd + 1);
            i = destEnd + 1;
            continue;
          }
        } else if (definedRefLabels.size > 0 && chunk[labelEnd + 1] === "[") {
          const refEnd = bracketClosers.get(labelEnd + 1);
          if (refEnd !== undefined) {
            const rawRef = chunk.slice(labelEnd + 2, refEnd);
            const lookup = rawRef.length === 0 ? chunk.slice(i + 2, labelEnd) : rawRef;
            if (
              lookup.length <= MAX_REF_LABEL_LENGTH &&
              definedRefLabels.has(normalizeRefLabel(lookup))
            ) {
              out += keepNewlines(chunk, i, refEnd + 1);
              i = refEnd + 1;
              continue;
            }
          }
        }
      }
    }

    // Link destinations `](url)` and defined full reference labels `][ref]` are hidden.
    if (ch === "]") {
      if (chunk[i + 1] === "(") {
        const destEnd = findLinkDestinationEnd(chunk, i + 1);
        if (destEnd >= 0) {
          out += "]" + keepNewlines(chunk, i + 1, destEnd + 1);
          i = destEnd + 1;
          continue;
        }
      } else if (definedRefLabels.size > 0 && chunk[i + 1] === "[") {
        const refEnd = bracketClosers.get(i + 1);
        if (refEnd !== undefined) {
          const rawRef = chunk.slice(i + 2, refEnd);
          if (
            rawRef.length > 0 &&
            rawRef.length <= MAX_REF_LABEL_LENGTH &&
            definedRefLabels.has(normalizeRefLabel(rawRef))
          ) {
            out += "]" + keepNewlines(chunk, i + 1, refEnd + 1);
            i = refEnd + 1;
            continue;
          }
        }
      }
    }

    // Backslash escapes render as the literal punctuation character.
    if (ch === "\\" && i + 1 < chunk.length && ESCAPABLE_PUNCTUATION.test(chunk[i + 1]!)) {
      out += chunk[i + 1]!;
      i += 2;
      continue;
    }

    // Decode HTML entities so rendered prose matches its own line without shifting line counts.
    if (ch === "&") {
      HTML_ENTITY.lastIndex = i;
      const entity = HTML_ENTITY.exec(chunk);
      if (entity) {
        out += decodeHTML(entity[0]).replace(/[\r\n]/g, " ");
        i = HTML_ENTITY.lastIndex;
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

function projectMarkdownLines(
  lines: readonly string[],
  definedRefLabels: ReadonlySet<string>,
  stripFootnoteDefs: boolean,
  lineStartCols?: readonly number[],
): string {
  const outLines: string[] = new Array(lines.length).fill("");
  const proseRuns: Array<Array<{ readonly index: number; readonly text: string }>> = [];
  let currentRun: Array<{ readonly index: number; readonly text: string }> = [];
  const enclosingListIndents = stripFootnoteDefs ? computeEnclosingListIndents(lines) : undefined;

  const flushRun = () => {
    if (currentRun.length === 0) return;
    proseRuns.push(currentRun);
    currentRun = [];
  };

  let fence: {
    readonly char: "`" | "~";
    readonly length: number;
    readonly quoteDepth: number;
    readonly listIndent: number;
  } | null = null;
  let inIndentedCode = false;
  let indentedCodeQuoteDepth = 0;
  let canStartIndentedCode = true;
  let inList = false;
  let activeFootnote: {
    readonly quoteDepth: number;
    readonly listIndent: number;
    sawBlank: boolean;
    fence: { readonly char: "`" | "~"; readonly length: number } | null;
  } | null = null;

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const initialCol = lineStartCols?.[index] ?? 0;

    if (fence !== null) {
      const stripped =
        fence.quoteDepth > 0 || fence.listIndent > 0
          ? stripExactContainerPrefix(raw, fence.quoteDepth, fence.listIndent)
          : { rest: raw, startCol: initialCol };
      if (stripped === null) {
        fence = null;
        canStartIndentedCode = true;
      } else {
        if (isFenceClose(stripped.rest, fence.char, fence.length, stripped.startCol)) {
          // Fence delimiter lines render no visible text.
          fence = null;
          canStartIndentedCode = true;
        } else {
          outLines[index] = raw;
        }
        continue;
      }
    }

    if (activeFootnote !== null) {
      const stripped = stripExactContainerPrefix(
        raw,
        activeFootnote.quoteDepth,
        activeFootnote.listIndent,
      );
      if (activeFootnote.fence !== null) {
        if (stripped === null) {
          activeFootnote = null;
        } else {
          const dedented =
            leadingColumns(stripped.rest, stripped.startCol) >= 4
              ? stripLeadingColumns(stripped.rest, 4, stripped.startCol)
              : stripped;
          if (
            isFenceClose(
              dedented.rest,
              activeFootnote.fence.char,
              activeFootnote.fence.length,
              dedented.startCol,
            )
          ) {
            activeFootnote.fence = null;
          }
          continue;
        }
      } else if (stripped !== null) {
        if (isBlankLine(stripped.rest)) {
          activeFootnote.sawBlank = true;
          continue;
        }
        if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
          activeFootnote.sawBlank = false;
          const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
          const innerFence = matchFenceOpen(dedented.rest, dedented.startCol);
          if (innerFence !== null) activeFootnote.fence = innerFence;
          continue;
        }
        if (!activeFootnote.sawBlank && !isFootnoteBlockBreak(stripped.rest, stripped.startCol)) {
          continue;
        }
        activeFootnote = null;
      } else {
        activeFootnote = null;
      }
    }

    const { depth: quoteDepth, rest, startCol } = stripBlockquotePrefix(raw, initialCol);

    if (inIndentedCode) {
      if (quoteDepth === indentedCodeQuoteDepth && leadingColumns(rest, startCol) >= 4) {
        outLines[index] = raw;
        continue;
      }
      if (quoteDepth === indentedCodeQuoteDepth && isBlankLine(rest)) {
        continue;
      }
      inIndentedCode = false;
      canStartIndentedCode = isBlankLine(rest);
    }

    if (stripFootnoteDefs && raw.includes("[^")) {
      const cand = scanFootnoteDefCandidate(raw, enclosingListIndents?.[index] ?? 0);
      if (cand !== null) {
        flushRun();
        const afterColon = raw.slice(cand.afterColonOffset);
        const trimmedAfter = afterColon.trimStart();
        const firstFence = matchFenceOpen(trimmedAfter);
        activeFootnote = {
          quoteDepth: cand.quoteDepth,
          listIndent: cand.listIndent,
          sawBlank: false,
          fence: firstFence,
        };
        inList = false;
        canStartIndentedCode = true;
        continue;
      }
    }

    if (isBlankLine(rest)) {
      canStartIndentedCode = true;
      currentRun.push({ index, text: "" });
      continue;
    }

    if (canStartIndentedCode && !inList && leadingColumns(rest, startCol) >= 4) {
      flushRun();
      inIndentedCode = true;
      indentedCodeQuoteDepth = quoteDepth;
      outLines[index] = raw;
      continue;
    }

    const fenceOpen = matchFenceOpen(rest, startCol);
    if (fenceOpen !== null) {
      flushRun();
      fence = { ...fenceOpen, quoteDepth, listIndent: 0 };
      inList = false;
      canStartIndentedCode = false;
      continue;
    }

    if (definedRefLabels.size > 0 && quoteDepth === 0) {
      const consumed = consumeLinkRefDef(lines, index, definedRefLabels);
      if (consumed > 0) {
        flushRun();
        inList = false;
        canStartIndentedCode = true;
        index += consumed - 1;
        continue;
      }
    }

    if (isListItemStart(rest, startCol)) {
      const listStart = stripListMarkerPrefix(rest, startCol);
      if (listStart !== null) {
        const inlineFence = matchFenceOpen(listStart.rest, listStart.startCol);
        if (inlineFence !== null) {
          flushRun();
          fence = { ...inlineFence, quoteDepth, listIndent: listStart.width };
          inList = true;
          canStartIndentedCode = false;
          continue;
        }
      }
      inList = true;
      canStartIndentedCode = false;
    } else if (isAtxHeading(rest, startCol) || isThematicBreak(rest, startCol)) {
      inList = false;
      canStartIndentedCode = true;
    } else if (leadingColumns(rest, startCol) < 2) {
      inList = false;
      canStartIndentedCode = false;
    } else {
      canStartIndentedCode = false;
    }

    currentRun.push({ index, text: raw });
  }

  flushRun();

  for (const run of proseRuns) {
    const processed = stripInlineHiddenMarkdown(
      run.map((entry) => entry.text).join("\n"),
      definedRefLabels,
    ).split("\n");
    for (let i = 0; i < run.length; i++) {
      outLines[run[i]!.index] = processed[i] ?? "";
    }
  }
  return outLines.join("\n");
}

/**
 * Projects Markdown body source into line-aligned visible text for selection line lookup.
 * Every `\n` stays at the same 1-based line index as the input while stripping hidden syntax
 * (HTML comments, footnote definitions, link URLs, defined reference labels/definitions, HTML
 * attributes, images) and decoding entities outside code blocks.
 */
export function visibleMarkdownSource(
  markdown: string,
  referenceSource: string = markdown,
): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const masked = maskHtmlComments(normalized);
  const normalizedRef =
    referenceSource === markdown
      ? masked
      : maskHtmlComments(referenceSource.replace(/\r\n?/g, "\n"));
  const definedRefLabels = collectDefinedRefLabels(normalizedRef);
  return projectMarkdownLines(masked.split("\n"), definedRefLabels, true);
}

/**
 * Projects a single footnote definition starting at 0-based `defStartLine` in `markdown` into
 * line-aligned visible text whose line 0 corresponds to `defStartLine`.
 */
export function visibleFootnoteSource(markdown: string, defStartLine: number): string | null {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const masked = maskHtmlComments(normalized);
  const lines = masked.split("\n");
  const startLine = lines[defStartLine];
  if (startLine === undefined) return null;
  const listIndents = computeEnclosingListIndents(lines);
  const cand = scanFootnoteDefCandidate(startLine, listIndents[defStartLine] ?? 0);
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

  const extracted: string[] = [firstBodyLine];
  const startCols: number[] = [firstStartCol];
  let sawBlank = false;
  let innerFence = matchFenceOpen(firstBodyLine, firstStartCol);

  for (let index = defStartLine + 1; index < lines.length; index++) {
    const stripped = stripExactContainerPrefix(lines[index]!, cand.quoteDepth, cand.listIndent);
    if (stripped === null) break;
    if (innerFence !== null) {
      const dedented =
        leadingColumns(stripped.rest, stripped.startCol) >= 4
          ? stripLeadingColumns(stripped.rest, 4, stripped.startCol)
          : stripped;
      extracted.push(dedented.rest);
      startCols.push(dedented.startCol);
      if (isFenceClose(dedented.rest, innerFence.char, innerFence.length, dedented.startCol)) {
        innerFence = null;
      }
      continue;
    }
    if (isBlankLine(stripped.rest)) {
      sawBlank = true;
      extracted.push("");
      startCols.push(stripped.startCol);
      continue;
    }
    if (leadingColumns(stripped.rest, stripped.startCol) >= 4) {
      sawBlank = false;
      const dedented = stripLeadingColumns(stripped.rest, 4, stripped.startCol);
      innerFence = matchFenceOpen(dedented.rest, dedented.startCol);
      extracted.push(dedented.rest);
      startCols.push(dedented.startCol);
      continue;
    }
    if (!sawBlank && !isFootnoteBlockBreak(stripped.rest, stripped.startCol)) {
      extracted.push(stripped.rest);
      startCols.push(stripped.startCol);
      continue;
    }
    break;
  }
  while (extracted.length > 1 && extracted.at(-1) === "") {
    extracted.pop();
    startCols.pop();
  }

  const definedRefLabels = collectDefinedRefLabels(masked);
  return projectMarkdownLines(extracted, definedRefLabels, false, startCols);
}
