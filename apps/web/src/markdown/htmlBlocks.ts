import type { Nodes } from "hast";

export const VOID = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);

// Unlike CommonMark, an HTML parser keeps `=` in an unquoted attribute value (`src=a.png?size=2`).
// As in an HTML parser, an attribute can follow a quoted value directly, and a `/` after a space
// or quote that does not end the tag (`<img src="a" / >`) separates attributes like a space.
export const ELEMENT_TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:(?:(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))+|(?<=["']))[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'<>`]+))?)*)(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))*(\/?)>/y;

export interface HtmlTagScanState {
  nextCommentClose: number;
  nextPiClose: number;
  nextGt: number;
}

export function createHtmlTagScanState(): HtmlTagScanState {
  return {
    nextCommentClose: -1,
    nextPiClose: -1,
    nextGt: -1,
  };
}

/**
 * Matches a non-element HTML token (`<!--...-->`, `<!...>`, `<?...?>`) at `at` in strictly O(N)
 * amortized time. Unclosed `<!--` stops before the next `<` (preserving following tags like
 * `</blockquote>` or `<b>`) or after the next `>`.
 */
export function matchSpecialHtmlTokenEnd(
  html: string,
  at: number,
  state: HtmlTagScanState,
): number {
  const next = html.charCodeAt(at + 1);
  if (next === 33) {
    if (html.startsWith("<!--", at)) {
      if (html.charCodeAt(at + 4) === 62) return at + 5;
      if (html.charCodeAt(at + 4) === 45 && html.charCodeAt(at + 5) === 62) return at + 6;
      if (state.nextCommentClose < at + 4) {
        const close = html.indexOf("-->", at + 4);
        state.nextCommentClose = close >= 0 ? close : Number.POSITIVE_INFINITY;
      }
      if (state.nextCommentClose < Number.POSITIVE_INFINITY) return state.nextCommentClose + 3;
      const nextLt = html.indexOf("<", at + 4);
      if (state.nextGt < at + 4) {
        const gt = html.indexOf(">", at + 4);
        state.nextGt = gt >= 0 ? gt : Number.POSITIVE_INFINITY;
      }
      if (state.nextGt < Number.POSITIVE_INFINITY && (nextLt < 0 || state.nextGt < nextLt)) {
        return state.nextGt + 1;
      }
      return nextLt >= 0 ? nextLt : html.length;
    }
    if (state.nextGt < at + 2) {
      const gt = html.indexOf(">", at + 2);
      state.nextGt = gt >= 0 ? gt : Number.POSITIVE_INFINITY;
    }
    return state.nextGt < Number.POSITIVE_INFINITY ? state.nextGt + 1 : -1;
  }
  if (next === 63) {
    if (state.nextPiClose < at + 2) {
      const close = html.indexOf("?>", at + 2);
      state.nextPiClose = close >= 0 ? close : Number.POSITIVE_INFINITY;
    }
    return state.nextPiClose < Number.POSITIVE_INFINITY ? state.nextPiClose + 2 : -1;
  }
  return -1;
}

// Start tags an HTML parser closes an open `<p>` for.
export const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);

const HEADING = /^h[1-6]$/;
const LISTS = new Set(["ul", "ol", "dl", "menu"]);
const LIST_ITEMS = new Set(["li", "dd", "dt"]);
const TABLE_PARENTS = new Map<string, readonly string[]>([
  ["col", []],
  ["td", ["tr"]],
  ["th", ["tr"]],
  ["tr", ["thead", "tbody", "tfoot", "table"]],
  ...["thead", "tbody", "tfoot", "caption", "colgroup"].map((tag) => [tag, ["table"]] as const),
]);
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
// What keeps `</p>` from closing a `<p>` around it.
const PARAGRAPH_SCOPE = [
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
];

/** Roughly how much an element adds to a block's size, in characters of text. */
const ELEMENT_SIZE = 8;

export function hastSize(node: Nodes): number {
  let size = 0;
  const pending: Nodes[] = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.type === "text") size += next.value.length;
    else if ("children" in next) {
      size += ELEMENT_SIZE;
      for (const child of next.children) pending.push(child);
    }
  }
  return size;
}

export interface HtmlBlock {
  readonly tagName: string;
  readonly start: number;
  readonly end: number;
  /** Characters of text, plus ELEMENT_SIZE for each element. */
  readonly size: number;
}

/** Whether an HTML parser may close or drop an element for this start tag, given what is open. */
function mayImplyEndTag(tagName: string, open: readonly string[]): boolean {
  const parent = open.at(-1);
  if (tagName === "a") return open.includes("a");
  if (CLOSES_PARAGRAPH.has(tagName) && open.includes("p")) return true;
  if (LIST_ITEMS.has(tagName))
    return !LISTS.has(parent ?? "") && open.some((tag) => LIST_ITEMS.has(tag));
  if (HEADING.test(tagName)) return HEADING.test(parent ?? "");
  const parents = TABLE_PARENTS.get(tagName);
  if (parents) return !parents.includes(parent ?? "");
  return RUBY_PARTS.has(tagName);
}

/**
 * The top-level elements of Words' HTML, found without building a tree, which costs several times
 * what Words does. This follows only tags that nest as written; `readBlock` reads one whose raw
 * HTML relies on an HTML parser's implied end tags, and returns where it ends and its size.
 */
export function htmlBlocks(
  html: string,
  readBlock: (start: number) => { readonly end: number; readonly size: number },
): HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  const tag = new RegExp(ELEMENT_TAG.source, "y");
  const scanState = createHtmlTagScanState();
  const open: string[] = [];
  let svgDepth = 0;
  let start = 0;
  let blockTag = "";
  let size = 0;
  let last = 0;
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", last)) {
    const parent = open.at(-1);
    size += at - last;
    // Most tags are Words' own, `<p>` or `</p>`, which need no pattern to read.
    if (
      parent !== undefined &&
      html.charCodeAt(at + 1) === 47 &&
      html.startsWith(parent, at + 2) &&
      html.charCodeAt(at + 2 + parent.length) === 62
    ) {
      last = at + 3 + parent.length;
      open.pop();
      if (parent === "svg") svgDepth--;
    } else {
      const nextCode = html.charCodeAt(at + 1);
      if (nextCode === 33 || nextCode === 63) {
        const specialEnd = matchSpecialHtmlTokenEnd(html, at, scanState);
        if (specialEnd >= 0) {
          last = specialEnd;
          continue;
        }
        last = at + 1;
        size++;
        continue;
      }
      tag.lastIndex = at;
      const match = tag.exec(html);
      if (!match) {
        last = at + 1;
        size++;
        continue;
      }
      last = tag.lastIndex;
      const tagName = match[2]!.toLowerCase();
      let implied = false;
      if (match[1]) {
        const heading = HEADING.test(tagName);
        implied = heading && open.some((name) => HEADING.test(name));
        const opened = open.lastIndexOf(tagName);
        if (opened < 0 && !implied) continue;
        const closed = open.slice(Math.max(opened, 0));
        implied ||= tagName === "p" && closed.some((name) => PARAGRAPH_SCOPE.includes(name));
        if (!implied) {
          svgDepth -= closed.filter((name) => name === "svg").length;
          open.length = opened;
        }
      } else {
        const inSvg = svgDepth > 0 || tagName === "svg";
        if (open.length === 0) {
          // An HTML parser ignores table parts outside a table.
          if (TABLE_PARENTS.has(tagName)) continue;
          start = at;
          blockTag = tagName;
          size = 0;
        }
        // An `<a>` without attributes is text unless it closes, and SVG tags keep their case.
        implied =
          (tagName === "a" && !match[3]?.trim()) ||
          (inSvg ? tagName !== match[2] : mayImplyEndTag(tagName, open));
        size += ELEMENT_SIZE;
        if (!implied && !VOID.has(tagName) && (!match[4] || !inSvg)) {
          open.push(tagName);
          if (tagName === "svg") svgDepth++;
        }
      }
      if (implied) {
        ({ end: last, size } = readBlock(start));
        open.length = 0;
        svgDepth = 0;
      }
    }
    if (open.length === 0) blocks.push({ tagName: blockTag, start, end: last, size });
  }
  if (open.length > 0) {
    blocks.push({ tagName: blockTag, start, end: html.length, size: size + html.length - last });
  }
  return blocks;
}
