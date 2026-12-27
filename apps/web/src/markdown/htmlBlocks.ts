import type { Nodes } from "hast";

export const VOID = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);

// Unlike CommonMark, an HTML parser keeps `=` in an unquoted attribute value (`src=a.png?size=2`).
// As in an HTML parser, an attribute can follow a quoted value directly, and a `/` after a space
// or quote that does not end the tag (`<img src="a" / >`) separates attributes like a space.
export const ELEMENT_TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:(?:(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))+|(?<=["']))[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'<>`]+))?)*)(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))*(\/?)>/y;

interface CachedNeedle {
  noCloseFrom: number;
  lastFrom: number;
  lastFound: number;
}

export interface HtmlTagScanState {
  readonly commentClose: CachedNeedle;
  readonly piClose: CachedNeedle;
  readonly gt: CachedNeedle;
}

function createCachedNeedle(): CachedNeedle {
  return { noCloseFrom: Number.POSITIVE_INFINITY, lastFrom: -1, lastFound: -1 };
}

export function createHtmlTagScanState(): HtmlTagScanState {
  return {
    commentClose: createCachedNeedle(),
    piClose: createCachedNeedle(),
    gt: createCachedNeedle(),
  };
}

function findCachedNeedle(html: string, needle: string, from: number, cache: CachedNeedle): number {
  if (from >= cache.noCloseFrom) return -1;
  if (cache.lastFrom >= 0 && from >= cache.lastFrom && from <= cache.lastFound) {
    return cache.lastFound;
  }
  const found = html.indexOf(needle, from);
  if (found < 0) {
    if (from < cache.noCloseFrom) cache.noCloseFrom = from;
    return -1;
  }
  cache.lastFrom = from;
  cache.lastFound = found;
  return found;
}

/**
 * Matches a non-element HTML token (`<!--...-->`, `<!...>`, `<?...?>`) at `at` in strictly O(N)
 * amortized time (safe even when `readBlock` re-scans from an earlier block start). Unclosed `<!--`
 * stops before the next `<` (preserving following tags like `</blockquote>` or `<b>`) or after `>`.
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
      const close = findCachedNeedle(html, "-->", at + 4, state.commentClose);
      if (close >= 0) return close + 3;
      const nextLt = html.indexOf("<", at + 4);
      const gt = findCachedNeedle(html, ">", at + 4, state.gt);
      if (gt >= 0 && (nextLt < 0 || gt < nextLt)) return gt + 1;
      return nextLt >= 0 ? nextLt : html.length;
    }
    const gt = findCachedNeedle(html, ">", at + 2, state.gt);
    return gt >= 0 ? gt + 1 : -1;
  }
  if (next === 63) {
    const close = findCachedNeedle(html, "?>", at + 2, state.piClose);
    return close >= 0 ? close + 2 : -1;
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
const PARAGRAPH_SCOPE = new Set([
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
]);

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
function mayImplyEndTag(
  tagName: string,
  parent: string | undefined,
  openCounts: ReadonlyMap<string, number>,
  listItemCount: number,
): boolean {
  if (tagName === "a") return (openCounts.get("a") ?? 0) > 0;
  if (CLOSES_PARAGRAPH.has(tagName) && (openCounts.get("p") ?? 0) > 0) return true;
  if (LIST_ITEMS.has(tagName)) return !LISTS.has(parent ?? "") && listItemCount > 0;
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
  scanState: HtmlTagScanState = createHtmlTagScanState(),
): HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  const tag = new RegExp(ELEMENT_TAG.source, "y");
  const open: string[] = [];
  const openCounts = new Map<string, number>();
  let listItemCount = 0;
  let headingCount = 0;
  let svgDepth = 0;
  const pushOpen = (name: string) => {
    open.push(name);
    openCounts.set(name, (openCounts.get(name) ?? 0) + 1);
    if (LIST_ITEMS.has(name)) listItemCount += 1;
    if (HEADING.test(name)) headingCount += 1;
    if (name === "svg") svgDepth += 1;
  };
  const popOpen = () => {
    const popped = open.pop();
    if (popped === undefined) return undefined;
    const next = (openCounts.get(popped) ?? 1) - 1;
    if (next <= 0) openCounts.delete(popped);
    else openCounts.set(popped, next);
    if (LIST_ITEMS.has(popped)) listItemCount -= 1;
    if (HEADING.test(popped)) headingCount -= 1;
    if (popped === "svg") svgDepth -= 1;
    return popped;
  };
  const clearOpen = () => {
    open.length = 0;
    openCounts.clear();
    listItemCount = 0;
    headingCount = 0;
    svgDepth = 0;
  };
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
      popOpen();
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
        implied = heading && headingCount > 0;
        const hasOpenTag = (openCounts.get(tagName) ?? 0) > 0;
        if (!hasOpenTag && !implied) continue;
        if (!implied) {
          let opened = open.length - 1;
          let hitsParagraphScope = false;
          while (opened >= 0 && open[opened] !== tagName) {
            if (tagName === "p" && PARAGRAPH_SCOPE.has(open[opened]!)) hitsParagraphScope = true;
            opened -= 1;
          }
          if (hitsParagraphScope) {
            implied = true;
          } else {
            while (open.length > opened) popOpen();
          }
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
          (inSvg
            ? tagName !== match[2]
            : mayImplyEndTag(tagName, parent, openCounts, listItemCount));
        size += ELEMENT_SIZE;
        if (!implied && !VOID.has(tagName) && (!match[4] || !inSvg)) {
          pushOpen(tagName);
        }
      }
      if (implied) {
        ({ end: last, size } = readBlock(start));
        clearOpen();
      }
    }
    if (open.length === 0) blocks.push({ tagName: blockTag, start, end: last, size });
  }
  if (open.length > 0) {
    blocks.push({ tagName: blockTag, start, end: html.length, size: size + html.length - last });
  }
  return blocks;
}
