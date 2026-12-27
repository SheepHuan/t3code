import { decodeHTML } from "entities";

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_DEF = /^[ ]{0,3}\[\^((?:[^\s\]\\]|\\.)+)\]:[ \t]*(.*)$/;
const LINK_REF_DEF = /^[ ]{0,3}\[(?!\^)((?:[^\]\\]|\\.)+)\]:/;
const LINK_REF_TITLE_LINE =
  /^[ ]{0,3}(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))[ \t]*$/;
const FOOTNOTE_BLOCK_BREAK = /^[ ]{0,3}(?:[#>`~]|[-*+][ \t]|\d+[.)][ \t]|\[\^)/;
const LIST_ITEM_START = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const HEADING_OR_BREAK = /^[ ]{0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/;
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

function isBlankLineAfterNewline(text: string, newlineIndex: number): boolean {
  let i = newlineIndex + 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10) return true;
    if (code !== 32 && code !== 9) return false;
    i += 1;
  }
  return false;
}

function keepNewlines(text: string, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10) out += "\n";
  }
  return out;
}

/** O(N) pre-scan matching each inline code opening backtick run to its closing run in the same paragraph. */
function computeBacktickClosers(text: string): Map<number, number> {
  const closers = new Map<number, number>();
  if (!text.includes("`")) return closers;
  const runs: Array<{ readonly start: number; readonly ticks: number }> = [];
  const flushParagraph = () => {
    if (runs.length < 2) {
      runs.length = 0;
      return;
    }
    const indicesByTicks = new Map<number, number[]>();
    for (let idx = 0; idx < runs.length; idx++) {
      const { ticks } = runs[idx]!;
      let list = indicesByTicks.get(ticks);
      if (list === undefined) {
        list = [];
        indicesByTicks.set(ticks, list);
      }
      list.push(idx);
    }
    const cursorByTicks = new Map<number, number>();
    let idx = 0;
    while (idx < runs.length) {
      const { start, ticks } = runs[idx]!;
      const list = indicesByTicks.get(ticks)!;
      let cursor = cursorByTicks.get(ticks) ?? 0;
      while (cursor < list.length && list[cursor]! <= idx) cursor += 1;
      cursorByTicks.set(ticks, cursor);
      if (cursor < list.length) {
        const closeIdx = list[cursor]!;
        closers.set(start, runs[closeIdx]!.start + ticks);
        idx = closeIdx + 1;
      } else {
        idx += 1;
      }
    }
    runs.length = 0;
  };
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10 && isBlankLineAfterNewline(text, i)) {
      flushParagraph();
      i += 1;
      continue;
    }
    if (code !== 96) {
      i += 1;
      continue;
    }
    let runEnd = i + 1;
    while (runEnd < text.length && text.charCodeAt(runEnd) === 96) runEnd += 1;
    runs.push({ start: i, ticks: runEnd - i });
    i = runEnd;
  }
  flushParagraph();
  return closers;
}

/** O(N) pre-scan matching `[` to `]` within each paragraph, skipping code spans and escapes. */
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
    if (ch === "\\" && i + 1 < text.length) {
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
    } else if (ch === "]" && stack.length > 0) {
      closers.set(stack.pop()!, i);
    }
    i += 1;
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
      if (ch === "\\" && i + 1 < text.length) {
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
      if (ch === "\\" && i + 1 < text.length) {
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
    if (ch === "\\" && i + 1 < text.length) {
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
  let quote: 0 | 1 | 2 = 0; // 0 = none, 1 = '"', 2 = "'"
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
  const backtickClosers = computeBacktickClosers(chunk);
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

    // HTML comments render nothing.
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

/**
 * Projects Markdown source into line-aligned visible text for selection line lookup.
 * Every `\n` stays at the same 1-based line index as the input while stripping hidden syntax
 * (link URLs, defined reference labels/definitions, comments, HTML attributes, images) and
 * decoding entities outside code blocks so rendered text matches its true source line.
 */
export function visibleMarkdownSource(
  markdown: string,
  mode: "body" | "footnotes",
  targetFootnoteLabel?: string,
): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const outLines: string[] = new Array(lines.length).fill("");
  const proseRuns: Array<Array<{ readonly index: number; readonly text: string }>> = [];
  let currentRun: Array<{ readonly index: number; readonly text: string }> = [];
  const definedRefLabels = new Set<string>();
  const seenFootnoteLabels = new Set<string>();
  const targetFootnoteLower = targetFootnoteLabel?.toLowerCase();

  const flushRun = () => {
    if (currentRun.length === 0) return;
    proseRuns.push(currentRun);
    currentRun = [];
  };

  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  let inIndentedCode = false;
  let canStartIndentedCode = true;
  let inList = false;
  let inFootnoteDef = false;
  let activeTargetFootnote = false;
  let sawBlankInFootnote = false;
  let afterLinkRefDef = false;

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;

    if (fence !== null) {
      const trimmed = raw.trimEnd();
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
      const closes =
        closeMatch !== null &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.length;
      if (mode === "body" ? !inFootnoteDef : activeTargetFootnote) {
        outLines[index] = raw;
      }
      if (closes) {
        fence = null;
        canStartIndentedCode = true;
      }
      continue;
    }

    if (inIndentedCode) {
      if (/^(?: {4}|\t)/.test(raw)) {
        if (mode === "body") outLines[index] = raw;
        continue;
      }
      if (raw.trim() === "") {
        continue;
      }
      inIndentedCode = false;
      canStartIndentedCode = false;
    }

    if (afterLinkRefDef) {
      afterLinkRefDef = false;
      if (LINK_REF_TITLE_LINE.test(raw)) {
        flushRun();
        continue;
      }
    }

    const footnoteMatch = FOOTNOTE_DEF.exec(raw);
    if (footnoteMatch !== null) {
      const labelLower = footnoteMatch[1]!.toLowerCase();
      const isFirst = !seenFootnoteLabels.has(labelLower);
      seenFootnoteLabels.add(labelLower);
      inFootnoteDef = true;
      activeTargetFootnote =
        mode === "footnotes" &&
        isFirst &&
        (targetFootnoteLower === undefined || labelLower === targetFootnoteLower);
      sawBlankInFootnote = false;
      inList = false;
      canStartIndentedCode = false;
      if (activeTargetFootnote) {
        currentRun.push({ index, text: footnoteMatch[2]! });
      } else {
        flushRun();
      }
      continue;
    }

    if (inFootnoteDef) {
      if (raw.trim() === "") {
        sawBlankInFootnote = true;
        if (activeTargetFootnote) currentRun.push({ index, text: "" });
        else flushRun();
        continue;
      }
      if (/^(?: {2,}|\t)/.test(raw)) {
        sawBlankInFootnote = false;
        const dedented = raw.replace(/^(?: {2,4}|\t)/, "");
        const fenceMatch = FENCE_OPEN.exec(dedented);
        if (fenceMatch !== null && (fenceMatch[1]![0] === "~" || !fenceMatch[2]!.includes("`"))) {
          flushRun();
          fence = {
            char: fenceMatch[1]![0] as "`" | "~",
            length: fenceMatch[1]!.length,
          };
          if (activeTargetFootnote) outLines[index] = raw;
          continue;
        }
        if (activeTargetFootnote) currentRun.push({ index, text: dedented });
        else flushRun();
        continue;
      }
      if (!sawBlankInFootnote && !FOOTNOTE_BLOCK_BREAK.test(raw)) {
        if (activeTargetFootnote) currentRun.push({ index, text: raw });
        else flushRun();
        continue;
      }
      inFootnoteDef = false;
      activeTargetFootnote = false;
      sawBlankInFootnote = false;
      canStartIndentedCode = true;
    }

    if (raw.trim() === "") {
      canStartIndentedCode = true;
      if (mode === "body") currentRun.push({ index, text: "" });
      else flushRun();
      continue;
    }

    if (canStartIndentedCode && !inList && /^(?: {4}|\t)/.test(raw)) {
      flushRun();
      inIndentedCode = true;
      if (mode === "body") outLines[index] = raw;
      continue;
    }

    const fenceMatch = FENCE_OPEN.exec(raw);
    if (fenceMatch !== null && (fenceMatch[1]![0] === "~" || !fenceMatch[2]!.includes("`"))) {
      flushRun();
      fence = {
        char: fenceMatch[1]![0] as "`" | "~",
        length: fenceMatch[1]!.length,
      };
      inList = false;
      canStartIndentedCode = false;
      if (mode === "body") outLines[index] = raw;
      continue;
    }

    const linkRefMatch = LINK_REF_DEF.exec(raw);
    if (linkRefMatch !== null) {
      const normalized = normalizeRefLabel(linkRefMatch[1]!);
      if (normalized.length > 0 && normalized.length <= MAX_REF_LABEL_LENGTH) {
        definedRefLabels.add(normalized);
      }
      afterLinkRefDef = true;
      inList = false;
      canStartIndentedCode = true;
      flushRun();
      continue;
    }

    if (LIST_ITEM_START.test(raw)) {
      inList = true;
      canStartIndentedCode = false;
    } else if (HEADING_OR_BREAK.test(raw)) {
      inList = false;
      canStartIndentedCode = true;
    } else if (!/^(?: {2,}|\t)/.test(raw)) {
      inList = false;
      canStartIndentedCode = false;
    } else {
      canStartIndentedCode = false;
    }

    if (mode === "body") {
      currentRun.push({ index, text: raw });
    } else {
      flushRun();
    }
  }

  flushRun();

  // Process prose runs after collecting every link reference definition across the whole input.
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
