import { decodeHTML } from "entities";

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_DEF = /^[ ]{0,3}\[\^(?:[^\s\]\\]|\\.)+\]:[ \t]*(.*)$/;
const LINK_REF_DEF = /^[ ]{0,3}\[(?!\^)(?:[^\]\\]|\\.)+\]:/;
const LINK_REF_TITLE_LINE =
  /^[ ]{0,3}(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))[ \t]*$/;
const FOOTNOTE_BLOCK_BREAK = /^[ ]{0,3}(?:[#>`~]|[-*+][ \t]|\d+[.)][ \t]|\[\^)/;
const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/y;
const HTML_TAG_START = /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])/y;
const HTML_ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const ESCAPABLE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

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

function findInlineCodeEnd(text: string, openEnd: number, ticks: number): number {
  let i = openEnd;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10 && isBlankLineAfterNewline(text, i)) return -1;
    if (code !== 96) {
      i += 1;
      continue;
    }
    let runEnd = i + 1;
    while (runEnd < text.length && text.charCodeAt(runEnd) === 96) runEnd += 1;
    if (runEnd - i === ticks) return i;
    i = runEnd;
  }
  return -1;
}

/** Finds the closing `)` of a Markdown inline link destination/title without crossing a blank line. */
function findLinkDestinationEnd(text: string, openParen: number): number {
  let i = openParen + 1;
  let depth = 1;
  let quote: string | null = null;
  let inAngle = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) return -1;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (inAngle) {
      if (ch === ">") inAngle = false;
      else if (ch === "\n") return -1;
      i += 1;
      continue;
    }
    if (ch === "<") {
      inAngle = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Finds the closing `]` of a reference label `[label]` without crossing a blank line. */
function findBracketLabelEnd(text: string, openBracket: number): number {
  let i = openBracket + 1;
  let depth = 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) return -1;
    if (ch === "`") {
      let runEnd = i + 1;
      while (runEnd < text.length && text.charCodeAt(runEnd) === 96) runEnd += 1;
      const close = findInlineCodeEnd(text, runEnd, runEnd - i);
      i = close >= 0 ? close + (runEnd - i) : runEnd;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function findHtmlTagEnd(text: string, openAngle: number): number {
  let i = openAngle + 1;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" && isBlankLineAfterNewline(text, i)) return -1;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
    i += 1;
  }
  return -1;
}

function stripInlineHiddenMarkdown(chunk: string): string {
  let out = "";
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i]!;

    // Inline code spans render literally (no entity decoding or link stripping).
    if (ch === "`") {
      let runEnd = i + 1;
      while (runEnd < chunk.length && chunk.charCodeAt(runEnd) === 96) runEnd += 1;
      const ticks = runEnd - i;
      const close = findInlineCodeEnd(chunk, runEnd, ticks);
      if (close >= 0) {
        out += chunk.slice(i, close + ticks);
        i = close + ticks;
      } else {
        out += chunk.slice(i, runEnd);
        i = runEnd;
      }
      continue;
    }

    // HTML comments render nothing.
    if (chunk.startsWith("<!--", i)) {
      const close = chunk.indexOf("-->", i + 4);
      if (close >= 0) {
        out += keepNewlines(chunk, i, close + 3);
        i = close + 3;
        continue;
      }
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
        const end = findHtmlTagEnd(chunk, i);
        if (end >= 0) {
          out += keepNewlines(chunk, i, end + 1);
          i = end + 1;
          continue;
        }
      }
    }

    // Images (`![alt](url)` or `![alt][ref]`) do not produce selectable text nodes.
    if (ch === "!" && chunk[i + 1] === "[") {
      const labelEnd = findBracketLabelEnd(chunk, i + 1);
      if (labelEnd >= 0) {
        if (chunk[labelEnd + 1] === "(") {
          const destEnd = findLinkDestinationEnd(chunk, labelEnd + 1);
          if (destEnd >= 0) {
            out += keepNewlines(chunk, i, destEnd + 1);
            i = destEnd + 1;
            continue;
          }
        } else if (chunk[labelEnd + 1] === "[") {
          const refEnd = findBracketLabelEnd(chunk, labelEnd + 1);
          if (refEnd >= 0) {
            out += keepNewlines(chunk, i, refEnd + 1);
            i = refEnd + 1;
            continue;
          }
        }
      }
    }

    // Link destinations `](url)` and full reference labels `][ref]` are hidden in rendered text.
    if (ch === "]") {
      if (chunk[i + 1] === "(") {
        const destEnd = findLinkDestinationEnd(chunk, i + 1);
        if (destEnd >= 0) {
          out += "]" + keepNewlines(chunk, i + 1, destEnd + 1);
          i = destEnd + 1;
          continue;
        }
      } else if (chunk[i + 1] === "[") {
        const refEnd = findBracketLabelEnd(chunk, i + 1);
        if (refEnd >= 0) {
          out += "]" + keepNewlines(chunk, i + 1, refEnd + 1);
          i = refEnd + 1;
          continue;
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
 * (link URLs, reference definitions, comments, HTML attributes, images) and decoding entities
 * outside code so rendered text matches its true source line.
 */
export function visibleMarkdownSource(markdown: string, mode: "body" | "footnotes"): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const outLines: string[] = new Array(lines.length).fill("");
  const proseBuffer: Array<{ readonly index: number; readonly text: string }> = [];

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    const processed = stripInlineHiddenMarkdown(
      proseBuffer.map((entry) => entry.text).join("\n"),
    ).split("\n");
    for (let i = 0; i < proseBuffer.length; i++) {
      outLines[proseBuffer[i]!.index] = processed[i] ?? "";
    }
    proseBuffer.length = 0;
  };

  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  let inFootnoteDef = false;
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
      if (mode === "body" ? !inFootnoteDef : inFootnoteDef) {
        outLines[index] = raw;
      }
      if (closes) fence = null;
      continue;
    }

    if (afterLinkRefDef) {
      afterLinkRefDef = false;
      if (LINK_REF_TITLE_LINE.test(raw)) {
        flushProse();
        continue;
      }
    }

    const footnoteMatch = FOOTNOTE_DEF.exec(raw);
    if (footnoteMatch !== null) {
      inFootnoteDef = true;
      sawBlankInFootnote = false;
      if (mode === "footnotes") {
        proseBuffer.push({ index, text: footnoteMatch[1]! });
      } else {
        flushProse();
      }
      continue;
    }

    if (inFootnoteDef) {
      if (raw.trim() === "") {
        sawBlankInFootnote = true;
        if (mode === "footnotes") proseBuffer.push({ index, text: "" });
        else flushProse();
        continue;
      }
      if (/^(?: {2,}|\t)/.test(raw)) {
        sawBlankInFootnote = false;
        const dedented = raw.replace(/^(?: {2,4}|\t)/, "");
        const fenceMatch = FENCE_OPEN.exec(dedented);
        if (fenceMatch !== null && (fenceMatch[1]![0] === "~" || !fenceMatch[2]!.includes("`"))) {
          flushProse();
          fence = {
            char: fenceMatch[1]![0] as "`" | "~",
            length: fenceMatch[1]!.length,
          };
          if (mode === "footnotes") outLines[index] = raw;
          continue;
        }
        if (mode === "footnotes") proseBuffer.push({ index, text: dedented });
        else flushProse();
        continue;
      }
      if (!sawBlankInFootnote && !FOOTNOTE_BLOCK_BREAK.test(raw)) {
        if (mode === "footnotes") proseBuffer.push({ index, text: raw });
        else flushProse();
        continue;
      }
      inFootnoteDef = false;
      sawBlankInFootnote = false;
    }

    const fenceMatch = FENCE_OPEN.exec(raw);
    if (fenceMatch !== null && (fenceMatch[1]![0] === "~" || !fenceMatch[2]!.includes("`"))) {
      flushProse();
      fence = {
        char: fenceMatch[1]![0] as "`" | "~",
        length: fenceMatch[1]!.length,
      };
      if (mode === "body") outLines[index] = raw;
      continue;
    }

    if (LINK_REF_DEF.test(raw)) {
      afterLinkRefDef = true;
      flushProse();
      continue;
    }

    if (mode === "body") {
      proseBuffer.push({ index, text: raw });
    } else {
      flushProse();
    }
  }

  flushProse();
  return outLines.join("\n");
}
