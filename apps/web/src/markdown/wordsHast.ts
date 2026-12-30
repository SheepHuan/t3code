import type { Element, ElementContent, Root, Text } from "hast";
import {
  init as initWords,
  renderToHtml as wordsRenderToHtml,
  type RenderOptions as WordsRenderOptions,
} from "@pierre/words/core";
import wordsWasm from "@pierre/words/wasm";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";
import { resolveCodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { resolveCodexFileCitationLink } from "@t3tools/shared/codexFileCitations";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import type { ReferenceAutolink } from "@t3tools/client-runtime/source-control-clients";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveChangeRequestMediaUrl } from "@t3tools/client-runtime/pull-request-references";
import { markdownWithWholeDisplayMath, mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { expandIndentedCodeTabs } from "@t3tools/shared/markdownListIndentation";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import { GITHUB_ALERT_MARKER } from "@t3tools/shared/markdownGithubAlerts";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import { absoluteFilePathMatches, escapeFileLinkDollars } from "@t3tools/shared/markdownLinks";
import {
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "@t3tools/shared/markdownHast";

import { rehypeChipPunctuation } from "../components/chat/markdownChipPunctuation";
import { createHeadingIds, rehypeHeadingIds } from "../components/chat/markdownFragments";
import { rehypeTextDirection } from "../components/chat/markdownTextDirection";
import {
  CLOSES_PARAGRAPH,
  createHtmlTagScanState,
  ELEMENT_TAG,
  hastSize,
  type HtmlBlock,
  htmlBlocks,
  type HtmlTagScanState,
  matchSpecialHtmlTokenEnd,
  VOID,
} from "./htmlBlocks";

const MAX_HTML_STACK_DEPTH = 256;

/** What a kind of message adds to chat Markdown. Pass a stable object: renderers cache by it. */
export interface MarkdownExtensions {
  /**
   * A sent user message: a single `~` stays text, and a written list number that breaks the
   * sequence stays, so the bubble shows what the composer showed.
   */
  readonly userMessage?: boolean;
  /** Spaces typed at the start of a line show, as the composer showed them (keepLeadingWhitespace). */
  readonly leadingWhitespace?: boolean;
  /** A saved file's Markdown, which must not load URLs or act: links, images and HTML are text. */
  readonly inert?: boolean;
  /**
   * The whole message flattened to one line of text and math, or `fallback` when empty.
   * `html: "text"` shows raw HTML as its source instead of dropping it.
   */
  readonly preview?: {
    readonly fallback: string;
    readonly maxLength: number;
    readonly html?: "text";
  };
  /** A change request's body: root-relative media resolve on its host, and references link. */
  readonly changeRequest?: {
    readonly provider: string;
    readonly url: string;
    readonly autolinks: ((text: string) => ReadonlyArray<ReferenceAutolink>) | null;
  };
  /** An issue's body: root-relative media resolve on its host, with no other forge formatting. */
  readonly mediaPage?: { readonly provider: string; readonly url: string };
  /** Expand GitHub `:alias:` emoji shortcodes in prose outside code. */
  readonly githubEmoji?: boolean;
  /**
   * Chunked Markdown footnote rendering mode:
   * - `"omit"` hides the per-chunk `<section data-footnotes>`.
   * - `"omit-seeded"` also strips the synthetic leading `<p>` used to seed prior footnote numbers.
   * - `"only"` keeps only the `<section data-footnotes>` element.
   */
  readonly footnotes?: "omit" | "omit-seeded" | "only";
}

export interface WordsHastOptions {
  /** `$…$`, `$$…$$` and `math` code blocks render as SVG. */
  readonly math: boolean;
  /** Soft line breaks render as `<br>`, as remark-breaks does. */
  readonly breaks: boolean;
  /** Raw HTML shows as the text it was written as. */
  readonly escapeHtml: boolean;
  /** `★ Insight ───` blocks render as insight callouts. */
  readonly insights: boolean;
  /** An agent's reply: a Codex question block that ends it renders without its `:::` lines. */
  readonly questions?: boolean;
  readonly extensions: MarkdownExtensions;
}

const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];

const RAW_HEADING = /<h[12][\s/>]/i;
const HEADING = /^h[1-6]$/;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;

// The elements that scope the search for an open `<p>`.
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
// HTML special elements stop implicit list item closing, except address, div, and p.
const LIST_ITEM_SCOPE = new Set(
  "applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input li link listing main marquee menu meta nav noembed noframes noscript object ol param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);

// What a new ruby base or annotation container, or else a new reading or bracket, closes.
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
const RUBY_READINGS = new Set(["rb", "rp", "rt"]);
const isRuby = (node: Root | Element) => node.type === "element" && node.tagName === "ruby";

// Where implicit cell and row closing stops, so a table inside a cell keeps its own.
const TABLE_SCOPE = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
// A caption or column group left open closes at the next row, cell or table part, as in HTML.
const CAPTION_AND_COLGROUP = new Set(["caption", "colgroup"]);
const TABLE_PARTS = new Set("caption col colgroup tbody td tfoot th thead tr".split(" "));

type RenderOptions = Omit<WordsRenderOptions, "frontmatter">;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// Browsers can disable WebAssembly (JIT off by policy, CSP); renderToHtml then falls back below.
try {
  initWords(new WebAssembly.Module(wordsWasm));
} catch {}

function renderToHtml(markdown: string, options: RenderOptions, fallback = markdown): Uint8Array {
  try {
    return wordsRenderToHtml(markdown, options);
  } catch {
    return encoder.encode(
      `<p>${fallback.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\n", "<br>")}</p>`,
    );
  }
}

const decode = (value: string) => (value.includes("&") ? decodeHTML(value) : value);

function properties(source: string | undefined, inSvg: boolean): Element["properties"] {
  const result: Element["properties"] = {};
  if (!source) return result;
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1]!;
    const info = find(inSvg ? svgSchema : htmlSchema, inSvg ? name : name.toLowerCase());
    if (Object.hasOwn(result, info.property)) continue;
    const raw = match[2] ?? match[3] ?? match[4];
    if (raw === undefined) {
      result[info.property] = info.boolean || info.overloadedBoolean ? true : "";
      continue;
    }
    // Attribute values decode as attributes: `&copy=` in a query stays as written.
    const value = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
    result[info.property] =
      info.spaceSeparated || info.commaSeparated
        ? value.split(info.commaSeparated ? "," : /\s+/).filter(Boolean)
        : info.boolean
          ? true
          : value;
  }
  return result;
}

interface Tokenized {
  readonly root: Root;
  /** Elements with a `data-sourcepos`, which raw HTML can write too. */
  readonly positioned: Element[];
  /** `<br />` elements followed by `\n`; raw `<br />\n` can match this shape until filtered. */
  readonly hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }>;
  /** How much of the HTML was read. */
  readonly end: number;
}

const markdownHardBreaks = new WeakSet<Element>();

/** Whether `node` is a Markdown hard line break from Words, not a raw HTML `<br>`. */
export function isMarkdownHardBreak(node: ElementContent | undefined): boolean {
  return node?.type === "element" && markdownHardBreaks.has(node);
}

/**
 * Hast for Words' HTML. Its own markup is well formed; raw HTML closes where its end tags say,
 * and is sanitized afterwards, so a misnested tag can only change structure, never safety.
 * With `blockAt`, it reads only the top-level block that starts there.
 */
function tokenize(
  html: string,
  offsetOf: (byte: number) => number,
  rawBreakTag?: string,
  blockAt?: number,
  scanState: HtmlTagScanState = createHtmlTagScanState(),
): Tokenized {
  const root: Root = { type: "root", children: [] };
  const positioned: Element[] = [];
  const hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }> = [];
  const stack: Array<Root | Element> = [root];
  let svgDepth = 0;
  let last = blockAt ?? 0;
  // rehypePreserveBareAnchorPlaceholders: an `<a>` with no attributes that never closes is text.
  // One that does close also closed the attributed anchor it opened in (`nested`), as `<a>` does.
  const anchors: Array<{
    element: Element;
    parent: Root | Element;
    tag: string;
    nested: boolean;
  } | null> = [];
  // Where `anchors` holds attributed ones (`null`), so finding the last is not a scan.
  const links: number[] = [];
  const popAnchor = () => {
    const anchor = anchors.pop();
    if (links.at(-1) === anchors.length) links.pop();
    return anchor;
  };
  // Bare anchors never closed, or closed by a later attributed one: each opening tag stays as text.
  const unclosed = new Map<Element, { tag: string; parent: Root | Element }>();
  // The attributed anchor opened last, which the next attributed `<a>` closes.
  let link: Element | undefined;
  const text = (end: number) => {
    if (end <= last) return;
    const parent = stack.at(-1)!;
    const value = decode(html.slice(last, end));
    const previous = parent.children.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parent.children.push({ type: "text", value } as Text);
  };
  const tag = new RegExp(ELEMENT_TAG.source, "y");
  let isWholeBlock = false;
  let searchFrom = last;
  for (let at = html.indexOf("<", searchFrom); at >= 0; at = html.indexOf("<", searchFrom)) {
    const nextCode = html.charCodeAt(at + 1);
    if (nextCode === 33 || nextCode === 63) {
      const specialEnd = matchSpecialHtmlTokenEnd(html, at, scanState);
      if (specialEnd < 0) {
        searchFrom = at + 1;
        continue;
      }
      if (blockAt !== undefined && stack.length === 1 && root.children.length > 0) {
        isWholeBlock = !anchors.some((anchor) => anchor !== null);
        if (isWholeBlock) break;
      }
      text(at);
      last = specialEnd;
      searchFrom = last;
      continue;
    }
    tag.lastIndex = at;
    const match = tag.exec(html);
    if (!match) {
      searchFrom = at + 1;
      continue;
    }
    if (blockAt !== undefined && stack.length === 1 && root.children.length > 0) {
      isWholeBlock = !anchors.some((anchor) => anchor !== null);
      if (isWholeBlock) break;
    }
    text(at);
    last = tag.lastIndex;
    searchFrom = last;
    const tagName = match[2]!.toLowerCase();
    // An HTML parser reads `</br>` as `<br>`, without its attributes.
    const endBreak = Boolean(match[1]) && tagName === "br" && svgDepth === 0;
    if (match[1] && !endBreak) {
      const anchor = tagName === "a" ? popAnchor() : undefined;
      if (tagName === "p" && openParagraph(stack) < 0) {
        // A stray `</p>` is an empty paragraph to an HTML parser.
        (stack.at(-1)!.children as ElementContent[]).push({
          type: "element",
          tagName: "p",
          properties: {},
          children: [],
        });
        continue;
      }
      // Any heading end tag closes the open heading, as `<h2>Title</h3>` does in an HTML parser.
      const heading = HEADING.test(tagName);
      const at = stack.findLastIndex(
        (node) =>
          node.type === "element" &&
          (node.tagName === tagName || (heading && HEADING.test(node.tagName))),
      );
      if (at > 0) {
        for (let index = at; index < stack.length; index++) {
          if ((stack[index] as Element).tagName === "svg") svgDepth--;
        }
        stack.length = at;
      }
      if (anchor?.nested) {
        popAnchor();
        const outer = stack.findLastIndex(
          (node) => node.type === "element" && node.tagName === "a",
        );
        if (outer > 0) {
          stack.length = outer;
          anchor.parent.children.splice(anchor.parent.children.indexOf(anchor.element), 1);
          (stack.at(-1)!.children as ElementContent[]).push(anchor.element);
        }
      }
      continue;
    }
    const inSvg = svgDepth > 0 || tagName === "svg";
    // Table parts outside a table are ignored, as in an HTML parser; keeping them traps </p>.
    if (
      !inSvg &&
      TABLE_PARTS.has(tagName) &&
      !stack.some((node) => node.type === "element" && node.tagName === "table")
    ) {
      continue;
    }
    if (!inSvg && (tagName === "li" || tagName === "dd" || tagName === "dt")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "li" ? openTag === "li" : openTag === "dd" || openTag === "dt") {
          stack.length = index;
          break;
        }
        if (LIST_ITEM_SCOPE.has(openTag)) break;
      }
    }
    // A new cell closes the open cell and a new row the open row, as an HTML parser does.
    if (!inSvg && (tagName === "td" || tagName === "th" || tagName === "tr")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "tr" ? openTag === "tr" : openTag === "td" || openTag === "th") {
          stack.length = index;
          break;
        }
        if (CAPTION_AND_COLGROUP.has(openTag)) stack.length = index;
        if (TABLE_SCOPE.has(openTag) || CAPTION_AND_COLGROUP.has(openTag)) break;
      }
    }
    // A new section, caption or column group closes the open section, row and cell in its table.
    if (!inSvg && (TABLE_SECTIONS.has(tagName) || CAPTION_AND_COLGROUP.has(tagName))) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (TABLE_SECTIONS.has(openTag)) stack.length = index;
        // Rows written straight in the table sat in an implicit section, which this closes too.
        else if (openTag === "table") stack.length = index + 1;
        if (TABLE_SECTIONS.has(openTag) || openTag === "table") break;
      }
    }
    // A ruby base, reading or bracket ends the open one inside its ruby, as an HTML parser does.
    if (!inSvg && RUBY_PARTS.has(tagName) && stack.some(isRuby)) {
      const parts = tagName === "rb" || tagName === "rtc" ? RUBY_PARTS : RUBY_READINGS;
      while (parts.has((stack.at(-1) as Element).tagName)) stack.pop();
    }
    if (!inSvg && CLOSES_PARAGRAPH.has(tagName)) {
      const paragraph = openParagraph(stack);
      if (paragraph > 0) stack.length = paragraph;
    }
    // A heading start tag closes the heading it opens in, as `<h1>Title<h2>` does in an HTML parser.
    const current = stack.at(-1)!;
    if (!inSvg && HEADING.test(tagName) && current.type === "element") {
      if (HEADING.test(current.tagName)) stack.length--;
    }
    const attributed = !endBreak && Boolean(match[3]?.trim());
    const outer = !inSvg && attributed && tagName === "a" ? (links.pop() ?? -1) : -1;
    if (outer >= 0) {
      // Bare anchors opened inside the attributed one close with it and stay text.
      for (const anchor of anchors.splice(outer)) {
        if (anchor) unclosed.set(anchor.element, anchor);
      }
      const at = link ? stack.indexOf(link) : -1;
      if (at > 0) stack.length = at;
    }
    const element: Element = {
      type: "element",
      // SVG keeps its children's camelCase names; the svg element itself is `svg` in any case.
      tagName: inSvg && tagName !== "svg" ? match[2]! : tagName,
      properties: properties(endBreak ? undefined : match[3], inSvg),
      children: [],
    };
    const sourcepos = element.properties.dataSourcepos;
    if (typeof sourcepos === "string") {
      delete element.properties.dataSourcepos;
      const [start, end] = sourcepos.split("-").map((byte) => offsetOf(Number(byte)));
      element.position = {
        start: { line: 1, column: start! + 1, offset: start! },
        end: { line: 1, column: end! + 1, offset: end! },
      };
      positioned.push(element);
    }
    const parent = stack.at(-1)!;
    (parent.children as ElementContent[]).push(element);
    if (
      !inSvg &&
      !endBreak &&
      tagName === "br" &&
      html[last] === "\n" &&
      (match[0] === "<br />" || (rawBreakTag !== undefined && match[0] === rawBreakTag))
    ) {
      hardBreaks.push({ element, raw: match[0] !== "<br />" });
    }
    if (tagName === "a") {
      if (attributed && !inSvg) link = element;
      if (attributed) links.push(anchors.length);
      anchors.push(
        attributed ? null : { element, parent, tag: match[0], nested: anchors.at(-1) === null },
      );
    }
    // The HTML parser ignores `/>` on elements that are not void, such as `<a/>`.
    if (!VOID.has(tagName) && (!match[4] || !inSvg) && stack.length < MAX_HTML_STACK_DEPTH) {
      stack.push(element);
      if (tagName === "svg") svgDepth++;
    }
    // An HTML parser drops the line ending right after `<pre>` and `<listing>`.
    if (!inSvg && (tagName === "pre" || tagName === "listing")) {
      last += /^(?:\r\n?|\n)/.exec(html.slice(last, last + 2))?.[0].length ?? 0;
      searchFrom = last;
    }
  }
  const end = isWholeBlock ? last : html.length;
  if (!isWholeBlock) text(end);
  for (const anchor of anchors) {
    if (anchor) unclosed.set(anchor.element, anchor);
  }
  // One pass per outermost placeholder, so a long chain of them moves each child once.
  for (const [element, { tag, parent }] of unclosed) {
    if (parent.type === "element" && unclosed.has(parent)) continue;
    const flat: ElementContent[] = [{ type: "text", value: tag }];
    const pending = element.children.toReversed();
    element.children = [];
    for (let node = pending.pop(); node; node = pending.pop()) {
      const nested = node.type === "element" ? unclosed.get(node) : undefined;
      if (node.type !== "element" || !nested) {
        flat.push(node);
        continue;
      }
      flat.push({ type: "text", value: nested.tag });
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
      node.children = [];
    }
    const siblings = parent.children as ElementContent[];
    const at = siblings.indexOf(element);
    // Not `splice(...flat)`: a long chain passes more arguments than a call allows.
    if (at >= 0) parent.children = siblings.slice(0, at).concat(flat, siblings.slice(at + 1));
  }
  normalizeRawTables(root);
  // Words ends each block with a newline; hast from remark has none after the last.
  const lastChild = root.children.at(-1);
  if (lastChild?.type === "text") {
    lastChild.value = lastChild.value.replace(/\n$/, "");
    if (lastChild.value.trim() === "") root.children.pop();
  }
  return { root, positioned, hardBreaks, end };
}

const positionKey = (node: Element) =>
  `${node.tagName.toLowerCase()}:${node.position!.start.offset}-${node.position!.end.offset}`;

/**
 * Words marks neither an underlined heading nor a raw HTML one, so a raw one shows as a heading
 * that escaping the source's HTML takes away or changes.
 */
function hasRawHeading(source: string, options: RenderOptions): boolean {
  if (options.escapeHtml || options.skipHtml || !RAW_HEADING.test(source)) return false;
  const headings = (node: Root | Element): string[] =>
    node.children.flatMap((child) =>
      child.type !== "element"
        ? []
        : child.tagName === "h1" || child.tagName === "h2"
          ? [child.tagName]
          : headings(child),
    );
  const raw = headings(parse(source, options)).join();
  return raw !== headings(parse(source, { ...options, escapeHtml: true })).join();
}

/**
 * Words' HTML for `markdown` as hast. A position marks what Words generated, so raw HTML that
 * writes its own `data-sourcepos` keeps none: Words' elements are those it also writes with raw
 * HTML escaped, and a range claimed more often than that is trusted for none of its claimants.
 */
function parse(markdown: string, options: RenderOptions): Root {
  const original = parseSource(markdown, options);
  if (!options.math) return original;
  const escaped = escapeFileLinkDollars(markdown, (links) => mathRanges(original, links));
  return escaped ? parseSource(markdown, options, escaped) : original;
}

function parseSource(
  markdown: string,
  options: RenderOptions,
  escaped?: ReturnType<typeof escapeFileLinkDollars>,
) {
  const source = escaped ? escaped.source : markdown;
  const parsedSource = options.texDelimiters ? markdownWithWholeDisplayMath(source, false) : source;
  const utf16 = utf16Offsets(source);
  const offsetOf = escaped ? (byte: number) => escaped.toOriginal(utf16(byte)) : utf16;
  const render = (escapeHtml?: true) =>
    tokenize(
      decoder.decode(
        renderToHtml(
          parsedSource,
          {
            ...options,
            ...(escapeHtml ? { escapeHtml } : {}),
            sourcePositions: true,
          },
          markdown,
        ),
      ),
      offsetOf,
    );
  const { root, positioned, hardBreaks } = render();
  // Only alert detection asks which breaks are Markdown's, so skip the probe render without a marker.
  if (hardBreaks.length > 0 && source.includes("[!")) {
    if (options.escapeHtml || options.skipHtml || !source.includes("<br />")) {
      for (const { element } of hardBreaks) markdownHardBreaks.add(element);
    } else {
      const rawBreakTag = `<br data-t3-raw-br-${Math.random().toString(36).slice(2)} />`;
      const probed = tokenize(
        decoder.decode(
          renderToHtml(
            source.replaceAll("<br />", rawBreakTag),
            { ...options, sourcePositions: true },
            markdown,
          ),
        ),
        offsetOf,
        rawBreakTag,
      ).hardBreaks;
      for (let index = 0; index < hardBreaks.length; index++) {
        if (probed[index]?.raw === false) markdownHardBreaks.add(hardBreaks[index]!.element);
      }
    }
  }
  if (options.escapeHtml || options.skipHtml || !/data-sourcepos/i.test(markdown)) return root;
  const generated = new Map<string, number>();
  for (const node of render(true).positioned) {
    const key = positionKey(node);
    generated.set(key, (generated.get(key) ?? 0) + 1);
  }
  const claimed = new Map<string, number>();
  for (const node of positioned) {
    const key = positionKey(node);
    claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  for (const node of positioned) {
    const key = positionKey(node);
    if (claimed.get(key)! > (generated.get(key) ?? 0)) delete node.position;
  }
  return root;
}

/** The stack index of the `<p>` an HTML parser would close, or -1 when none is in scope. */
function openParagraph(stack: ReadonlyArray<Root | Element>): number {
  for (let index = stack.length - 1; index > 0; index--) {
    const tagName = (stack[index] as Element).tagName;
    if (tagName === "p") return index;
    if (PARAGRAPH_SCOPE.has(tagName)) return -1;
  }
  return -1;
}

/** parse5 puts a raw HTML table's rows in a `<tbody>`; Words' own tables start with `<thead>`. */
function normalizeRawTables(root: Root) {
  // A loop, not recursion: raw HTML can nest deeper than the call stack.
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const child of node.children) if (child.type === "element") pending.push(child);
    if (node.type === "element" && node.tagName === "table") normalizeRawTable(node);
  }
}

function normalizeRawTable(node: Element) {
  const first = node.children.findIndex((child) => isElement(child, "tr"));
  if (first < 0) return;
  const children = node.children.slice(0, first);
  let rows: ElementContent[] | undefined;
  for (const child of node.children.slice(first)) {
    if (isElement(child, "tr")) {
      if (!rows) {
        rows = [];
        children.push({ type: "element", tagName: "tbody", properties: {}, children: rows });
      }
      rows.push(child);
    } else if (rows && child.type === "text" && /^[\t\n\f\r ]*$/.test(child.value)) {
      rows.push(child);
    } else {
      rows = undefined;
      children.push(child);
    }
  }
  node.children = children;
}

// Words leaves these raw in Markdown destinations, where micromark percent-encodes them.
const UNSAFE_URL_CHARACTERS = /[\\[\]`{}|^"<> ]/g;
const normalizeUri = (value: string) =>
  value.replace(UNSAFE_URL_CHARACTERS, (character) => encodeURIComponent(character));

const windowsPath = (url: string) => {
  const path = url.replace(/%5C/gi, "\\");
  return /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
};

const driveFileUrl = (path: string) => `file:///${path.replaceAll("\\", "/")}`;

const isElement = (node: unknown, tagName?: string): node is Element =>
  (node as Element | undefined)?.type === "element" &&
  (tagName === undefined || (node as Element).tagName === tagName);

const isElementNode = (node: ElementContent): node is Element => node.type === "element";

const isMarkdownImage = (node: unknown): boolean =>
  (isElement(node, "img") && node.position !== undefined) ||
  (isElement(node, "a") &&
    node.position !== undefined &&
    node.children.length === 1 &&
    isMarkdownImage(node.children[0]));

const BREAK: ElementContent = { type: "element", tagName: "br", properties: {}, children: [] };

// Words' math: these elements and presentation attributes, and no links or handlers.
const MATH_ELEMENTS = new Set(["svg", "g", "text", "tspan", "rect", "path"]);
const MATH_PROPERTIES = new Set([
  "xmlns",
  "width",
  "height",
  "viewBox",
  "fill",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "role",
  "ariaLabel",
  "x",
  "y",
  "dx",
  "dy",
  "d",
  "transform",
  "stroke",
  "strokeWidth",
  "textAnchor",
]);
const MATH_STYLE = /^(?:display|vertical-align|overflow|margin|white-space)$/;

function sanitizeMath(node: Element): Element | null {
  if (!MATH_ELEMENTS.has(node.tagName)) return null;
  const properties: Element["properties"] = {};
  for (const [key, value] of Object.entries(node.properties)) {
    if (MATH_PROPERTIES.has(key)) properties[key] = value;
  }
  if (typeof node.properties.style === "string") {
    const style = node.properties.style
      .split(";")
      .filter((rule) => MATH_STYLE.test(rule.split(":")[0]!.trim()))
      .join(";");
    if (style) properties.style = style;
  }
  const children: ElementContent[] = [];
  for (const child of node.children) {
    if (child.type === "text") children.push(child);
    else if (child.type === "element") {
      const clean = sanitizeMath(child);
      if (clean) children.push(clean);
    }
  }
  return { ...node, properties, children };
}

interface Walk {
  /** Words' hast for more Markdown, rendered with the same options; `indent` as leadingWhitespace's. */
  readonly render: (markdown: string, indent: number) => Root;
  /** Reference definitions for re-rendering `markdown`; its own come first, as the first one wins. */
  readonly definitions: (markdown: string) => string;
  readonly source: string;
  readonly options: WordsHastOptions;
  readonly mathEnabled: boolean;
  readonly math: Map<string, Element>;
  /** A per-render id prefix for math placeholders, which authored ids cannot share. */
  readonly mathKey: string;
  /** What insightSource opened each insight block with, when it opened any. */
  readonly insightMarker: RegExp | null;
  /** Soft breaks apply to headings: breaks are on and every heading is Markdown, not raw HTML. */
  readonly breakHeadings: boolean;
}

/** UTF-16 offsets for the UTF-8 byte offsets in Words' `data-sourcepos`. */
function utf16Offsets(source: string): (byte: number) => number {
  if (!/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const offsets: number[] = [];
  for (let index = 0; index < source.length; index++) {
    const code = source.codePointAt(index)!;
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    for (let byte = 0; byte < bytes; byte++) offsets.push(index);
    if (code >= 0x10000) index++;
  }
  offsets.push(source.length);
  return (byte) => offsets[byte] ?? source.length;
}

const sourceOf = (node: Element, source: string) =>
  node.position ? source.slice(node.position.start.offset, node.position.end.offset) : "";

const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";

/** A directive's attributes, as strings; anything else Words would never write reads as none. */
function directiveAttributes(node: Element): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(node.properties.dataAttributes ?? "{}"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** remarkCodexDirectives: what a directive Words parsed becomes, as the remark plugin builds it. */
function codexDirective(node: Element, walk: Walk, inLink: boolean): ElementContent {
  const name = node.properties.dataDirective;
  const attributes = directiveAttributes(node);
  const asText = (): ElementContent => {
    const value: ElementContent = { type: "text", value: sourceOf(node, walk.source) };
    return node.tagName === "div"
      ? { type: "element", tagName: "p", properties: {}, children: [value] }
      : value;
  };
  if (name === "codex-file-citation") {
    const citation = resolveCodexFileCitationLink(attributes);
    if (!citation || inLink) return asText();
    return {
      type: "element",
      tagName: "a",
      properties: { href: citation.href },
      children: [{ type: "text", value: citation.label }],
      ...(node.position ? { position: node.position } : {}),
    };
  }
  if (name === "codex-followup") {
    if (!attributes.prompt?.trim() || !node.children.map(textOf).join("").trim()) return asText();
    return { type: "element", tagName: "span", properties: {}, children: node.children };
  }
  const template = resolveCodexArtifactTemplate(attributes);
  if (!template) return asText();
  return {
    type: "element",
    tagName: "div",
    properties: {
      dataCodexArtifactTemplate: "true",
      dataArtifactKind: template.artifactKind,
      dataDisplayName: template.displayName,
      ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
      dataSkillDirectory: template.skillDirectory,
      dataSkillName: template.skillName,
    },
    children: [],
  };
}

const INLINE_PREFIX = "t3-markdown-inline-prefix ";

function stripPositions(node: ElementContent) {
  delete node.position;
  if (node.type === "element") node.children.forEach(stripPositions);
}

/**
 * remarkNormalizeListItemIndentation: four spaces after a list marker make indented code, but
 * agents mean wide indentation, so code starting on the marker's line is Markdown again. True
 * when it recovered the item, whose children it then has transformed.
 */
function recoverIndentedCode(
  item: Element,
  loose: () => boolean,
  walk: Walk,
  inLink: boolean,
  inCode: boolean,
): boolean {
  const code = item.children.find((child) => child.type === "element");
  const start = code?.position?.start.offset;
  const itemStart = item.position?.start.offset;
  if (!isElement(code, "pre") || start === undefined || itemStart === undefined) return false;
  let value = textOf(code);
  if (!/^[\t ]/.test(value)) return false;
  if (/[\r\n]/.test(walk.source.slice(itemStart, start)) || /[`~]/.test(walk.source[start]!)) {
    return false;
  }
  value = expandIndentedCodeTabs(value, walk.source, itemStart);
  // The trimmed first line sets where the item's content starts.
  const indent = [.../^[\t ]*/.exec(value)![0]].reduce(
    (column, character) => (character === "\t" ? (Math.floor(column / 4) + 1) * 4 : column + 1),
    0,
  );
  // The prefix keeps block syntax at the start, such as `#`, from opening a block.
  const source = `${walk.definitions(value)}${INLINE_PREFIX}${value.trim()}`;
  const recovered = walk.render(source, indent);
  const block = recovered.children.find((child) => child.type === "element");
  if (!block || !/^(?:p|h[1-6])$/.test(block.tagName)) return false;
  const first = block.children[0];
  if (first?.type !== "text" || !first.value.startsWith(INLINE_PREFIX)) return false;
  first.value = first.value.slice(INLINE_PREFIX.length);
  if (first.value === "") block.children.shift();
  transform(recovered, { ...walk, source }, inLink, inCode);
  transform(item, walk, inLink, inCode);
  let blocks = recovered.children.filter(
    (child) => !(child.type === "text" && child.value.trim() === ""),
  ) as ElementContent[];
  // Their positions point into `source`, not the message.
  blocks.forEach(stripPositions);
  let at = item.children.indexOf(code);
  let remove = 1;
  if (!loose()) {
    // A tight item shows its text bare, as remark-rehype unwraps its paragraphs.
    blocks = blocks.flatMap((block, index) => [
      ...(index > 0 ? [{ type: "text", value: "\n" } as Text] : []),
      ...(isElement(block, "p") ? block.children : [block]),
    ]);
    if (block.tagName === "p") {
      const isBlank = (node: ElementContent | undefined) =>
        node?.type === "text" && node.value.trim() === "";
      if (at === 1 && isBlank(item.children[0])) [at, remove] = [0, 2];
      if (at + remove === item.children.length - 1 && isBlank(item.children.at(-1))) remove++;
    }
  }
  item.children.splice(at, remove, ...blocks);
  return true;
}

/** remark-rehype's listLoose: a blank line between items, or an item Words wrote as paragraphs. */
function isLooseList(list: Root | Element, source: string): boolean {
  const items = (list.children as ElementContent[]).filter((child): child is Element =>
    isElement(child, "li"),
  );
  return items.some(
    (item, index) =>
      item.children.some((child) => isElement(child, "p")) ||
      (index > 0 &&
        /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(
          source.slice(
            items[index - 1]!.position?.end.offset ?? 0,
            item.position?.start.offset ?? 0,
          ),
        )),
  );
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

function keepListNumbers(list: Element, source: string) {
  let expected = Number(list.properties.start ?? 1);
  for (const item of list.children) {
    if (!isElement(item, "li")) continue;
    const offset = item.position?.start.offset;
    WRITTEN_NUMBER.lastIndex = offset ?? 0;
    const digits = offset === undefined ? undefined : WRITTEN_NUMBER.exec(source)?.[1];
    const value = digits === undefined ? expected : Number(digits);
    if (value !== expected) item.properties.value = String(value);
    expected = value + 1;
  }
}

/** What the chat's remark plugins add that Words does not. */
const link = (href: string, label: string, properties: Element["properties"] = {}): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, ...properties },
  children: [{ type: "text", value: label }],
});

/** Links in text: absolute file paths (remarkLinkAbsoluteFilePaths), then a change request's references. */
function linkText(value: string, walk: Walk): ElementContent[] | null {
  let parts: ElementContent[] = [];
  let offset = 0;
  for (const { index, path, href, isDrivePath } of absoluteFilePathMatches(value)) {
    if (index > offset) parts.push({ type: "text", value: value.slice(offset, index) });
    // A drive path links as a Markdown link to it does; ChatMarkdown keeps it text on a host
    // that cannot open drive paths.
    parts.push(
      link(
        isWindowsDrivePath(path) ? driveFileUrl(href) : href,
        path,
        isDrivePath ? { dataBareDrivePath: "" } : {},
      ),
    );
    offset = index + path.length;
  }
  if (offset < value.length) parts.push({ type: "text", value: value.slice(offset) });
  const autolinks = walk.options.extensions.changeRequest?.autolinks;
  if (autolinks) {
    parts = parts.flatMap((part) => {
      if (part.type !== "text") return [part];
      const found = autolinks(part.value);
      if (found.length === 0) return [part];
      const linked: ElementContent[] = [];
      let start = 0;
      for (const reference of found) {
        if (start < reference.index) {
          linked.push({ type: "text", value: part.value.slice(start, reference.index) });
        }
        linked.push(
          link(reference.url, reference.label, { dataPullRequestAutolink: reference.kind }),
        );
        start = reference.index + reference.text.length;
      }
      if (start < part.value.length) linked.push({ type: "text", value: part.value.slice(start) });
      return linked;
    });
  }
  return parts.length === 1 && parts[0]!.type === "text" ? null : parts;
}

function transform(node: Root | Element, walk: Walk, inLink: boolean, inCode: boolean) {
  let loose: boolean | undefined;
  const listIsLoose = () => (loose ??= isLooseList(node, walk.source));
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "text") {
      if (inCode) continue;
      if (walk.options.extensions.githubEmoji && child.value.includes(":")) {
        child.value = expandGithubEmojiAliases(child.value);
      }
      if (inLink) continue;
      const parts = linkText(child.value, walk);
      if (!parts) continue;
      children.splice(index, 1, ...parts);
      index += parts.length - 1;
      continue;
    }
    if (child.type !== "element") continue;
    // Words gives what it generates a source position; raw HTML that copies its attributes has none.
    if (child.properties.dataDirective !== undefined && child.position) {
      children[index] = codexDirective(child, walk, inLink);
      index--;
      continue;
    }
    const { tagName, properties: props } = child;
    if (tagName === "svg") {
      // Sanitizing drops SVG, so math waits under a placeholder until after it.
      const clean = walk.mathEnabled && child.position ? sanitizeMath(child) : null;
      if (clean) {
        const key = `${walk.mathKey}-${walk.math.size}`;
        walk.math.set(key, clean);
        children[index] = {
          type: "element",
          tagName: "span",
          properties: { id: key },
          children: [],
        };
      }
      continue;
    }
    if (tagName === "a" && props.dataFootnoteRef !== undefined) {
      // remark-rehype's footnote markup, before rehype-sanitize prefixes ids again.
      props.href = `#user-content-${String(props.href).slice(1)}`;
      props.id = `user-content-${String(props.id)}`;
      props.ariaDescribedBy = ["footnote-label"];
    } else if (tagName === "a" && props.dataFootnoteBackref !== undefined) {
      const { href, ariaLabel } = props;
      child.properties = {
        href: `#user-content-${String(href).slice(1)}`,
        dataFootnoteBackref: "",
        ariaLabel,
        className: ["data-footnote-backref"],
      };
    } else if (tagName === "li" && typeof props.id === "string" && props.id.startsWith("fn-")) {
      props.id = `user-content-${props.id}`;
    } else if (tagName === "section" && props.dataFootnotes !== undefined) {
      child.properties = { dataFootnotes: "", className: ["footnotes"] };
      child.children.unshift({
        type: "element",
        tagName: "h2",
        properties: { className: ["sr-only"], id: "footnote-label" },
        children: [{ type: "text", value: "Footnotes" }],
      });
    } else if (tagName === "a" && typeof props.href === "string") {
      // remarkNormalizeLinksAndTagInlineCode: a Windows drive path links as a file URL.
      const path = windowsPath(props.href);
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const href = page ? resolveChangeRequestMediaUrl(props.href, page) : props.href;
      props.href = path ? driveFileUrl(path) : normalizeUri(href);
    } else if (tagName === "img" && typeof props.src === "string") {
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const src = page ? resolveChangeRequestMediaUrl(props.src, page) : props.src;
      props.src = windowsPath(src) ?? normalizeUri(src);
    } else if (tagName === "code" && isElement(node, "pre")) {
      if (props.dataMeta !== undefined) {
        props.dataCodeMeta = props.dataMeta;
        delete props.dataMeta;
      }
    } else if (tagName === "code" && !inLink) {
      props.dataInlineCode = "";
    } else if (tagName === "ol" && walk.options.extensions.userMessage) {
      keepListNumbers(child, walk.source);
    } else if (tagName === "li") {
      // A block directive can become a paragraph during transform, making a tight list loose.
      if (
        loose !== undefined &&
        child.children.some(
          (part) => isElementNode(part) && part.properties.dataDirective !== undefined,
        )
      ) {
        loose = undefined;
      }
      const firstBlock = child.children.find(isElementNode);
      if (
        isElement(firstBlock, "pre") &&
        recoverIndentedCode(child, listIsLoose, walk, inLink, inCode)
      ) {
        continue;
      }
      // Tight items put the checkbox directly in `<li>`, loose ones inside its first `<p>`.
      const checkbox = isElement(child.children[0], "input")
        ? child.children[0]
        : isElement(firstBlock, "p") && isElement(firstBlock.children[0], "input")
          ? firstBlock.children[0]
          : undefined;
      if (checkbox) {
        props.className = ["task-list-item"];
        const { checked } = checkbox.properties;
        checkbox.properties = { type: "checkbox", checked, disabled: true };
        // Only the generated checkbox owns the marker, not raw HTML inputs in the same item.
        const start = child.position?.start.offset;
        const marker = start === undefined ? null : taskListMarkerOffset(walk.source, start);
        if (marker !== null) {
          checkbox.position = {
            start: { line: 1, column: marker + 1, offset: marker },
            end: { line: 1, column: marker + 4, offset: marker + 3 },
          };
        }
        if (node.type === "element") node.properties.className = ["contains-task-list"];
      }
      if (child.position) breakLines(child, walk.options.breaks);
    } else if (tagName === "p" && Object.keys(child.properties).length === 0) {
      // Words writes a Markdown paragraph bare; one with attributes is raw HTML, which keeps its
      // lines as written, as remark-breaks never touched raw HTML.
      breakLines(child, walk.options.breaks);
    } else if ((tagName === "h1" || tagName === "h2") && walk.breakHeadings) {
      // An underlined heading can span lines; a raw HTML one keeps its lines as written.
      breakLines(child, true);
    } else if (tagName === "blockquote") {
      // remarkGithubAlerts
      const paragraph = child.children.find((item) => item.type === "element");
      if (isElement(paragraph, "p")) {
        const leadingSpace =
          isElement(paragraph.children[0], "span") &&
          "dataLeadingWhitespace" in paragraph.children[0].properties
            ? 1
            : 0;
        const first = paragraph.children[leadingSpace];
        const text = first?.type === "text" ? first.value : "";
        const insight = leadingSpace === 0 ? walk.insightMarker?.exec(text) : null;
        const alert = insight ? null : GITHUB_ALERT_MARKER.exec(text);
        const hardBreak =
          alert !== null &&
          !/[\r\n]$/.test(alert[0]) &&
          isMarkdownHardBreak(paragraph.children[leadingSpace + 1]);
        // An alert marker followed by more inline content on its line is text, as remarkGithubAlerts reads it.
        const match = insight
          ? ([insight[0], "insight"] as const)
          : alert &&
              (hardBreak ||
                (leadingSpace === 0 &&
                  (alert[0].endsWith("\n") || paragraph.children.length === 1)))
            ? alert
            : null;
        if (match && first?.type === "text") {
          if (hardBreak) {
            paragraph.children.splice(0, leadingSpace + 2);
            const next = paragraph.children[0];
            if (next?.type === "text") {
              next.value = next.value.replace(/^\r?\n/, "");
              if (next.value === "") paragraph.children.shift();
            }
          } else {
            first.value = first.value.slice(match[0].length);
            if (first.value === "") paragraph.children.shift();
          }
          if (paragraph.children.length === 0) {
            const at = child.children.indexOf(paragraph);
            const next = child.children[at + 1];
            // The line ending after it goes too, as remark leaves none for a removed paragraph.
            const blank = next?.type === "text" && next.value.trim() === "" ? 2 : 1;
            child.children.splice(at, blank);
          }
          props.dataAlert = match[1]!.toLowerCase();
        }
      }
    }
    transform(
      child,
      walk,
      inLink || tagName === "a",
      inCode || tagName === "code" || tagName === "pre",
    );
  }
}

/**
 * remark-breaks puts a `<br>` before every soft line ending, and remarkBreakAroundImageLines
 * before those next to a Markdown image. Both keep the line ending after it.
 */
/** A Markdown image alone on its line: nothing but a line ending (or the paragraph's edge) around it. */
function imageOwnsLine(items: ElementContent[], at: number): boolean {
  if (!isMarkdownImage(items[at])) return false;
  const before = items[at - 1];
  const after = items[at + 1];
  const startsLine =
    before === undefined ||
    (before.type === "text" && /\n[ \t]*$/.test(before.value)) ||
    isElement(before, "br");
  const endsLine = after === undefined || (after.type === "text" && /^[ \t]*\n/.test(after.value));
  return startsLine && endsLine;
}

const isBlockElement = (node: ElementContent | undefined) =>
  node?.type === "element" && CLOSES_PARAGRAPH.has(node.tagName);

/** Where the images that end a paragraph after its text start: a caption, then its screenshots. */
function trailingImagesStart(items: ElementContent[]): number | undefined {
  let start: number | undefined;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    if (isMarkdownImage(item)) start = at;
    else if (!isElement(item, "br") && !(item.type === "text" && !item.value.trim())) return start;
  }
  return undefined;
}

function breakLines(paragraph: Element, breaks: boolean) {
  const items = paragraph.children;
  // Inline elements recurse here under `breaks`; only a paragraph's own end is a caption's end.
  const trailing =
    paragraph.tagName === "p" || paragraph.tagName === "li"
      ? trailingImagesStart(items)
      : undefined;
  const trailingImage = trailing === undefined ? undefined : items[trailing];
  const beforeTrailing = trailing === undefined ? undefined : items[trailing - 1];
  // A line ending before the images breaks below; kept indentation already starts a line.
  if (
    trailing !== undefined &&
    beforeTrailing &&
    !(
      beforeTrailing.type === "element" &&
      (beforeTrailing.tagName === "br" ||
        (beforeTrailing.tagName === "span" && "dataLeadingWhitespace" in beforeTrailing.properties))
    ) &&
    !(beforeTrailing.type === "text" && /\n[ \t]*$/.test(beforeTrailing.value))
  ) {
    items.splice(trailing, 0, BREAK, { type: "text", value: "\n" });
    if (beforeTrailing.type === "text") {
      beforeTrailing.value = beforeTrailing.value.replace(/[ \t]+$/, "");
      if (!beforeTrailing.value) items.splice(trailing - 1, 1);
    }
  }
  for (let at = 0; at < items.length; at++) {
    const item = items[at]!;
    if (
      item.type === "element" &&
      breaks &&
      item.tagName !== "code" &&
      !CLOSES_PARAGRAPH.has(item.tagName)
    ) {
      breakLines(item, breaks);
    }
    if (item.type !== "text" || !item.value.includes("\n")) continue;
    const afterImage = imageOwnsLine(items, at - 1);
    const beforeImage =
      imageOwnsLine(items, at + 1) ||
      (trailingImage !== undefined && items[at + 1] === trailingImage);
    const afterBlock = isBlockElement(items[at - 1]) || (at === 0 && paragraph.tagName === "li");
    const beforeBlock =
      isBlockElement(items[at + 1]) || (at === items.length - 1 && paragraph.tagName === "li");
    const lines = item.value.split("\n");
    const parts: ElementContent[] = [];
    lines.forEach((line, index) => {
      // A hard break's own line ending follows its <br>, and adds no second one;
      // structural line endings around a list item's block children stay breaks between blocks.
      const afterHardBreak = index === 1 && lines[0] === "" && isElement(items[at - 1], "br");
      const blockBoundary =
        (index === 1 && lines[0] === "" && afterBlock) ||
        (index === lines.length - 1 && line === "" && beforeBlock);
      const breaksHere =
        index > 0 &&
        !afterHardBreak &&
        !blockBoundary &&
        (breaks || (index === 1 && afterImage) || (index === lines.length - 1 && beforeImage));
      if (index > 0) {
        if (breaksHere) {
          const previous = parts.at(-1);
          if (previous?.type === "text") previous.value = previous.value.replace(/[ \t]+$/, "");
          parts.push(BREAK);
        }
        parts.push({ type: "text", value: `\n${line}` });
      } else if (line) {
        parts.push({ type: "text", value: line });
      }
    });
    // Rejoin text that did not break, so the tree matches remark's text nodes.
    const merged: ElementContent[] = [];
    for (const part of parts) {
      const previous = merged.at(-1);
      if (part.type === "text" && previous?.type === "text") previous.value += part.value;
      else merged.push(part);
    }
    items.splice(at, 1, ...merged);
    at += merged.length - 1;
  }
}

/**
 * The wrapper copying reads (markdown-clipboard's MATH_SELECTOR): the formula's TeX, as the source
 * Words drew it from, so copying any part of a formula copies the whole of it.
 */
// A formula wider than its block scrolls, with room for the glyphs that reach past its box; in a
// table it keeps its width and the table scrolls.
const MATH_SCROLL = [
  "max-w-full",
  "overflow-x-auto",
  "overflow-y-hidden",
  "py-0.75",
  "in-[.chat-markdown-table-container]:max-w-none",
  "in-[.chat-markdown-table-container]:overflow-visible",
];

function mathWrapper(svg: Element): Element {
  const tex = String(svg.properties.ariaLabel ?? "").trim();
  const display = /display:\s*block/.test(String(svg.properties.style ?? ""));
  return {
    type: "element",
    tagName: "span",
    properties: display
      ? {
          className: ["chat-markdown-math-display", "block", "px-0.5", ...MATH_SCROLL],
          dataMarkdownMath: "display",
          dataMarkdownCopy: `\\[\n${tex}\n\\]\n\n`,
        }
      : {
          // Fallback math fonts can overhang Words' SVG by ~0.2em, especially in headings.
          className: ["inline-block", "align-middle", "px-[0.25em]", ...MATH_SCROLL],
          // An inherited rtl direction misplaces and clips the SVG's glyphs.
          dir: "ltr",
          dataMarkdownMath: "inline",
          dataMarkdownCopy: `\\(${tex}\\)`,
        },
    children: [svg],
  };
}

function restoreMath(node: Root | Element, math: Map<string, Element>) {
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    const id = child.properties.id;
    const svg = typeof id === "string" ? math.get(id.replace(/^user-content-/, "")) : undefined;
    if (svg) children[index] = mathWrapper(svg);
    else restoreMath(child, math);
  }
}

const addHeadingIds = rehypeHeadingIds();
const addTextDirection = rehypeTextDirection();
const preserveImageSourceMeta = rehypePreserveImageSourceMeta();
const normalizeLocalFileLinks = rehypeNormalizeLocalFileLinks();
const groupChipPunctuation = rehypeChipPunctuation();

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

interface InsightSource {
  readonly source: string;
  readonly tree: Root;
  readonly marker: RegExp;
  /** The offset in the message for an offset in `source`. */
  readonly toOriginal: (offset: number) => number;
}

/**
 * remarkAssistantInsights: a `★ Insight ───` line opens a quoted insight block, which a `───` line
 * at the same indentation closes; the end of the text closes one that never does. Lines in code
 * neither open nor close one, and an opening Words does not read as a quote's first line, as in
 * an HTML block or a quote's lazy line, stays text.
 */
function insightSource(text: string, options: RenderOptions): InsightSource | null {
  if (!text.includes("★ Insight")) return null;
  const code: Array<MarkdownRange> = [];
  const findCode = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "pre" && child.position) {
        code.push([child.position.start.offset!, child.position.end.offset!]);
      } else findCode(child);
    }
  };
  findCode(parse(text, options));
  // Footnotes are the last elements, wherever the message defines them.
  code.sort((a, b) => a[0] - b[0]);
  const nonce = Math.random().toString(36).slice(2);
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const anywhere = new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g");
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  const skipped = new Set<number>();
  for (;;) {
    const unopened = new Set<number>();
    // Each line's offset in the message and in the source, and how much longer it got.
    const offsets: Array<{ original: number; source: number; length: number; delta: number }> = [];
    let original = 0;
    let rewritten = 0;
    let opened = 0;
    const isCode = ascendingRangeLookup(code);
    let indent: string | undefined;
    const source = lines
      .map((line, lineIndex) => {
        const value = line.replace(/[\r\n]+$/u, "");
        const ending = line.slice(value.length);
        const inCode = isCode(original);
        let output = line;
        if (indent === undefined) {
          const opening = inCode
            ? null
            : INSIGHT_OPENING.exec(lineIndex === 0 ? value.replace(/^\uFEFF/u, "") : value);
          if (opening && !skipped.has(lineIndex)) {
            indent = opening[1] ?? "";
            opened++;
            unopened.add(lineIndex);
            output = `> [!T3-INSIGHT-${nonce}-${lineIndex}]${ending}`;
          }
        } else {
          const closing = inCode ? null : INSIGHT_CLOSING.exec(value);
          if (closing && closing[1] === indent) {
            indent = undefined;
            output = ending;
          } else output = `> ${line}`;
        }
        offsets.push({
          original,
          source: rewritten,
          length: line.length,
          delta: output.length - line.length,
        });
        original += line.length;
        rewritten += output.length;
        return output;
      })
      .join("");
    if (opened === 0) return null;
    const tree = parse(source, options);
    let stranded = false;
    const visit = (node: Root | Element, quoteStart: Text | undefined) => {
      for (const child of node.children) {
        if (child.type === "text") {
          for (const found of child.value.matchAll(anywhere)) {
            if (child === quoteStart && found.index === 0) {
              unopened.delete(Number(found[1]));
              continue;
            }
            skipped.add(Number(found[1]));
            stranded = true;
          }
        } else if (child.type === "element") {
          const paragraph =
            child.tagName === "blockquote" ? child.children.find(isElementNode) : undefined;
          const first = isElement(paragraph, "p") ? paragraph.children[0] : undefined;
          visit(child, first?.type === "text" ? first : quoteStart);
        }
      }
    };
    visit(tree, undefined);
    // A marker the parser dropped, as in an HTML comment, opened no quote.
    for (const lineIndex of unopened) skipped.add(lineIndex);
    if (stranded || unopened.size > 0) continue;
    return {
      source,
      tree,
      marker,
      toOriginal: (offset) => {
        let low = 0;
        let high = offsets.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >>> 1;
          if (offsets[mid]!.source <= offset) low = mid;
          else high = mid - 1;
        }
        const line = offsets[low]!;
        return (
          line.original + Math.min(Math.max(offset - line.source - line.delta, 0), line.length)
        );
      },
    };
  }
}

/** Positions that point into an insight's rewritten source, moved back into the message. */
function restorePositions(node: Root | Element, toOriginal: (offset: number) => number) {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.position) {
      const start = toOriginal(child.position.start.offset!);
      const end = toOriginal(child.position.end.offset!);
      child.position = {
        start: { line: 1, column: start + 1, offset: start },
        end: { line: 1, column: end + 1, offset: end },
      };
    }
    restorePositions(child, toOriginal);
  }
}

const PREVIEW_SEPARATED = new Set([
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
]);

/** remarkThoughtPreview: the message as one line of text, keeping math, cut at `maxLength`. */
function flattenPreview(tree: Root, preview: NonNullable<MarkdownExtensions["preview"]>): Root {
  const children: ElementContent[] = [];
  let remaining = preview.maxLength;
  let fragments: string[] = [];
  const flush = () => {
    if (fragments.length === 0) return;
    children.push({ type: "text", value: fragments.join("").replace(/\s+/g, " ") });
    fragments = [];
  };
  const take = (value: string) => {
    const text = value.slice(0, remaining);
    remaining = text.length < value.length ? 0 : remaining - text.length;
    // A cut must not leave half a surrogate pair.
    return text.replace(/[\uD800-\uDBFF]$/, "");
  };
  const visit = (node: Root | ElementContent) => {
    if (remaining === 0) return;
    if (node.type === "text") {
      fragments.push(take(node.value));
      return;
    }
    if (
      node.type === "element" &&
      (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
    ) {
      return;
    }
    if (node.type === "element" && node.properties.dataMarkdownMath !== undefined) {
      flush();
      // One line has no room for display math, which a preview shows inline.
      const svg = node.children[0];
      children.push(
        node.properties.dataMarkdownMath === "display" && svg?.type === "element"
          ? mathWrapper({
              ...svg,
              properties: {
                ...svg.properties,
                style: "display:inline;vertical-align:middle;overflow:visible",
              },
            })
          : node,
      );
      return;
    }
    if (node.type === "element" && node.tagName === "img") {
      fragments.push(take(String(node.properties.alt ?? "")));
      return;
    }
    if (node.type === "element" && node.tagName === "br") {
      fragments.push(take(" "));
      return;
    }
    if (node.type !== "root" && node.type !== "element") return;
    const separates = node.type === "root" || PREVIEW_SEPARATED.has(node.tagName);
    let first = true;
    for (const child of node.children as ElementContent[]) {
      if (remaining === 0) break;
      if (child.type === "text" && child.value.trim() === "" && separates) continue;
      if (!first && separates) fragments.push(take(" "));
      first = false;
      visit(child);
    }
  };
  visit(tree);
  flush();
  const head = children[0];
  const tail = children.at(-1);
  if (head?.type === "text") head.value = head.value.trimStart();
  if (tail?.type === "text") tail.value = tail.value.trimEnd();
  const visible = children.some((child) => child.type !== "text" || child.value);
  return {
    type: "root",
    children: visible ? children : [{ type: "text", value: preview.fallback }],
  };
}

/** Links become their text, images their alt text, inline code plain text, Mermaid plain code. */
function makeInert(node: Root | Element) {
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    if (child.tagName === "a") {
      children.splice(index, 1, ...child.children);
      index--;
      continue;
    }
    if (child.tagName === "img") {
      children[index] = { type: "text", value: String(child.properties.alt ?? "") };
      continue;
    }
    if (child.tagName === "code" && child.properties.dataInlineCode !== undefined) {
      children[index] = { type: "text", value: textOf(child) };
      continue;
    }
    if (
      child.tagName === "code" &&
      [child.properties.className]
        .flat()
        .some((name) => String(name).toLowerCase() === "language-mermaid")
    ) {
      child.properties.className = ["language-text"];
    }
    makeInert(child);
  }
}

function isFootnotesSection(node: Root["children"][number]): boolean {
  return (
    node.type === "element" &&
    node.tagName === "section" &&
    node.properties.dataFootnotes !== undefined
  );
}

function isFootnoteSeedParagraph(node: Root["children"][number]): boolean {
  if (node.type !== "element" || node.tagName !== "p") return false;
  let hasRef = false;
  for (const child of node.children) {
    if (child.type === "text") {
      if (child.value.trim() !== "") return false;
      continue;
    }
    if (
      child.type === "element" &&
      child.tagName === "sup" &&
      child.children.length === 1 &&
      child.children[0]?.type === "element" &&
      child.children[0].tagName === "a" &&
      child.children[0].properties.dataFootnoteRef !== undefined
    ) {
      hasRef = true;
      continue;
    }
    return false;
  }
  return hasRef;
}

function applyFootnoteMode(hast: Root, mode: NonNullable<MarkdownExtensions["footnotes"]>) {
  if (mode === "only") {
    hast.children = hast.children.filter(isFootnotesSection);
    return;
  }
  let droppedSeed = mode !== "omit-seeded";
  const kept: Root["children"] = [];
  for (const child of hast.children) {
    if (isFootnotesSection(child)) continue;
    if (!droppedSeed && isFootnoteSeedParagraph(child)) {
      droppedSeed = true;
      continue;
    }
    if (kept.length === 0 && child.type === "text" && child.value.trim() === "") continue;
    kept.push(child);
  }
  while (kept.length > 0) {
    const tail = kept.at(-1);
    if (tail?.type === "text" && tail.value.trim() === "") kept.pop();
    else break;
  }
  hast.children = kept;
}

/** ChatMarkdown's sanitized hast for `text`, rendered by Words. */
export function wordsHast(markdown: string, options: WordsHastOptions): Root {
  const { extensions } = options;
  const text = options.questions === true ? blankCodexQuestionFences(markdown) : markdown;
  const mathEnabled = options.math && !extensions.userMessage;
  const renderOptions: RenderOptions = {
    math: mathEnabled,
    // llm-math's `\(…\)` and `\[…\]`, which agents write as often as `$`.
    texDelimiters: mathEnabled,
    autolinkBoundaries: true,
    // CommonMark's flanking rules leave `**文本。**后续` unclosed; this lets CJK emphasis close.
    cjk: true,
    singleTilde: !extensions.userMessage,
    leadingWhitespace: extensions.leadingWhitespace === true,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
    // Previews and inert Markdown drop raw HTML, as their remark plugins dropped html nodes.
    ...(extensions.preview?.html === "text"
      ? { escapeHtml: true }
      : extensions.preview || extensions.inert
        ? { skipHtml: true }
        : { escapeHtml: options.escapeHtml }),
  };
  const insights = options.insights ? insightSource(text, renderOptions) : null;
  const source = insights?.source ?? text;
  const tree = insights?.tree ?? parse(source, renderOptions);
  let documentDefinitions: string[] | undefined;
  const walk: Walk = {
    definitions: (markdown) =>
      [
        ...markdownReferenceDefinitions(markdown),
        ...(documentDefinitions ??= markdownReferenceDefinitions(source)),
      ]
        .map((definition) => `${definition}\n\n`)
        .join(""),
    render: (markdown, indent) =>
      parse(markdown, {
        ...renderOptions,
        leadingWhitespace: extensions.leadingWhitespace === true && { indent },
      }),
    source,
    options,
    mathEnabled,
    math: new Map(),
    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
    insightMarker: insights?.marker ?? null,
    breakHeadings: options.breaks && !hasRawHeading(source, renderOptions),
  };
  transform(tree, walk, false, false);
  preserveImageSourceMeta(tree as never);
  normalizeLocalFileLinks(tree as never);
  const hast = sanitizeChatHast(tree);
  if (insights) {
    restorePositions(hast, insights.toOriginal);
    // Stashed math sits outside the tree, and its wrapper copies the offsets when restored.
    restorePositions({ type: "root", children: [...walk.math.values()] }, insights.toOriginal);
  }
  if (walk.math.size > 0) restoreMath(hast, walk.math);
  if (extensions.footnotes) applyFootnoteMode(hast, extensions.footnotes);
  if (extensions.inert) makeInert(hast);
  if (extensions.preview) return flattenPreview(hast, extensions.preview);
  addHeadingIds(hast);
  addTextDirection(hast as never);
  groupChipPunctuation(hast as never);
  return hast;
}

export interface WordsBlocks {
  /** The file's top-level blocks. One without a `tagName` stands for the whole file. */
  readonly blocks: ReadonlyArray<Omit<HtmlBlock, "tagName"> & { readonly tagName?: string }>;
  /** Blocks `first` up to `last` as `wordsHast` gives them for the whole file. */
  readonly hast: (first: number, last: number, mathSearch?: boolean) => Root;
  /** The ids in those blocks when headings have them all, which is quicker to tell than `hast`. */
  readonly headingIds: (first: number, last: number) => readonly string[] | null;
}

// An attribute can follow a quoted value or a `/` with no space.
const HAS_ID = /[\s"'/]id\s*=/i;
const HEADING_TAG = /<h[1-6][\s>]/i;

/**
 * A file's Markdown for a list that shows a few blocks at a time. Words reads the whole file, so
 * references and footnotes resolve, but making hast of its HTML takes over ten times as long, so
 * that waits until blocks are asked for.
 */
export function wordsBlocks(markdown: string, math: boolean): WordsBlocks {
  const options: WordsHastOptions = {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  };
  const renderOptions: RenderOptions = {
    math,
    texDelimiters: math,
    autolinkBoundaries: true,
    cjk: true,
    singleTilde: true,
    leadingWhitespace: false,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
  };
  const baseTree = parse(markdown, renderOptions);
  const escaped = math
    ? escapeFileLinkDollars(markdown, (links) => mathRanges(baseTree, links))
    : null;
  const source = escaped ? escaped.source : markdown;
  const parsedSource = renderOptions.texDelimiters
    ? markdownWithWholeDisplayMath(source, false)
    : source;
  const utf16 = utf16Offsets(source);
  const offsetOf = escaped ? (byte: number) => escaped.toOriginal(utf16(byte)) : utf16;
  const copiesPositions = /data-sourcepos/i.test(markdown);
  const html = decoder.decode(
    renderToHtml(parsedSource, { ...renderOptions, sourcePositions: true }, markdown),
  );
  const sharedScanState = createHtmlTagScanState();
  const blocks = htmlBlocks(
    html,
    (start) => {
      const { root, end } = tokenize(html, () => 0, undefined, start, sharedScanState);
      return { end, size: hastSize(root) };
    },
    sharedScanState,
  );
  const isWhole = copiesPositions || blocks.length === 0;
  const part = (first: number, last: number) =>
    html.slice(first === 0 ? 0 : blocks[first]?.start, blocks[last]?.start);
  let documentDefinitions: string[] | undefined;
  const contentOf = (first: number, last: number) => {
    const tree = isWhole
      ? parse(markdown, renderOptions)
      : tokenize(part(first, last), offsetOf).root;
    const walk: Walk = {
      definitions: (chunk) =>
        [
          ...markdownReferenceDefinitions(chunk),
          ...(documentDefinitions ??= markdownReferenceDefinitions(markdown)),
        ]
          .map((definition) => `${definition}\n\n`)
          .join(""),
      render: (chunk) => parse(chunk, { ...renderOptions, leadingWhitespace: false }),
      source: markdown,
      options,
      mathEnabled: math,
      math: new Map(),
      mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
      insightMarker: null,
      breakHeadings: false,
    };
    transform(tree, walk, false, false);
    preserveImageSourceMeta(tree as never);
    normalizeLocalFileLinks(tree as never);
    const hast = sanitizeChatHast(tree);
    if (walk.math.size > 0) restoreMath(hast, walk.math);
    return hast;
  };

  // A repeated heading's id counts those before it, so they are read once the blocks after are.
  const headingIds = createHeadingIds();
  const idsByBlock = new Map<number, ReadonlyArray<string | undefined>>();
  let idsUpTo = 0;
  let isReserved = false;
  const readIdsUpTo = (block: number) => {
    if (!isReserved) {
      isReserved = true;
      if (HAS_ID.test(markdown)) {
        for (let index = 0; index < blocks.length; index++) {
          if (HAS_ID.test(part(index, index + 1))) {
            headingIds.reserve(contentOf(index, index + 1));
          }
        }
      }
    }
    for (; idsUpTo < block; idsUpTo++) {
      if (!HEADING_TAG.test(part(idsUpTo, idsUpTo + 1))) continue;
      idsByBlock.set(idsUpTo, headingIds.assign(contentOf(idsUpTo, idsUpTo + 1)));
    }
  };
  const idsIn = (first: number, last: number) => {
    const ids: Array<string | undefined> = [];
    for (let index = first; index < last; index++) ids.push(...(idsByBlock.get(index) ?? []));
    return ids;
  };

  return {
    blocks: isWhole ? [{ start: 0, end: markdown.length, size: markdown.length }] : blocks,
    hast: (first, last) => {
      const hast = contentOf(first, last);
      if (isWhole) addHeadingIds(hast);
      else {
        readIdsUpTo(first);
        if (idsUpTo === first) {
          idsByBlock.set(first, headingIds.assign(hast));
          idsUpTo = last;
        } else {
          headingIds.restore(hast, idsIn(first, last));
        }
      }
      addTextDirection(hast as never);
      groupChipPunctuation(hast as never);
      return hast;
    },
    headingIds: (first, last) => {
      if (isWhole || HAS_ID.test(part(first, last))) return null;
      readIdsUpTo(last);
      return idsIn(first, last).filter((id) => id !== undefined);
    },
  };
}

export interface CodexDirectiveSource {
  readonly name: string;
  readonly attributes: Record<string, string>;
  /** UTF-16 offsets of the whole directive in the source. */
  readonly start: number;
  readonly end: number;
  /** The label's text as written. */
  readonly label: string;
  /** Inside a link, where a file citation stays text. */
  readonly inLink: boolean;
}

/** The Codex directives in `markdown`, as Words reads them. */
export function codexDirectiveSources(markdown: string): CodexDirectiveSource[] {
  const found: CodexDirectiveSource[] = [];
  const visit = (node: Root | Element, inLink: boolean) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const name = child.properties.dataDirective;
      if (typeof name === "string" && child.position) {
        const { start, end } = child.position;
        const attributes = directiveAttributes(child);
        const hasLabel = textOf(child).trim().length > 0;
        found.push({
          name,
          attributes,
          start: start.offset!,
          end: end.offset!,
          label: hasLabel ? directiveLabel(markdown, child) : "",
          inLink,
        });
        if (name === "codex-followup" && (!hasLabel || !attributes.prompt?.trim())) continue;
      }
      visit(child, inLink || child.tagName === "a");
    }
  };
  visit(
    parse(markdown, {
      windowsPaths: true,
      autolinkBoundaries: true,
      directives: CODEX_DIRECTIVES,
    }),
    false,
  );
  return found;
}

/** The label of a directive as written, `:name[label]{…}`: brackets nest in it, and `\` escapes. */
function directiveLabel(markdown: string, directive: Element): string {
  const written = markdown.slice(directive.position!.start.offset, directive.position!.end.offset);
  const open = written.indexOf("[");
  if (open < 0) return "";
  // A nested link's destination can hold `]`, so skip each positioned descendant whole.
  const childEnds = new Map<number, number>();
  const offset = directive.position!.start.offset!;
  const collect = (node: Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (!child.position) collect(child);
      else
        childEnds.set(child.position.start.offset! - offset, child.position.end.offset! - offset);
    }
  };
  collect(directive);
  let depth = 0;
  for (let index = open; index < written.length; index++) {
    const character = written[index];
    if (index > open && childEnds.has(index)) index = childEnds.get(index)! - 1;
    else if (character === "\\") index++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return written.slice(open + 1, index);
  }
  return "";
}

/**
 * Words' HTML for `markdown` as hast, unsanitized and without the chat's additions. Code blocks,
 * links, list items and math carry source positions.
 */
export function markdownTree(
  markdown: string,
  options: { skipHtml?: boolean; escapeHtml?: boolean; singleTilde?: boolean; math?: boolean } = {},
): Root {
  return parse(markdown, {
    windowsPaths: true,
    autolinkBoundaries: true,
    cjk: true,
    skipHtml: options.skipHtml === true,
    escapeHtml: options.escapeHtml === true,
    singleTilde: options.singleTilde !== false,
    math: options.math === true,
    texDelimiters: options.math === true,
  });
}

// Raw HTML can hide a formula in an open quote or comment, or write its own `<svg>`.
const RAW_HTML = /<[a-z/!?]/i;
// `parseSource` turns formulas in a file link's label back into text.
const DOLLAR_LINK = /<a [^>]*?href="[^"]*(?:\$|%24)/;
const SVG_POSITION = /<svg [^<>]*?data-sourcepos="(\d+)-(\d+)"/g;

/** The formulas Words reads in `text`, as source offsets, for editors that keep math as source. */
export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  // Most drafts hold none of these, and one scan settles that.
  if (!/[$\\`~]/.test(text)) return [];
  // Words also reads a `$` formula across a line that ends in a backslash.
  if (!mayContainMath(text) && !(text.includes("$") && /\\[\r\n]/.test(text))) return [];
  const options: RenderOptions = { math: true, texDelimiters: true };
  const parsedSource = markdownWithWholeDisplayMath(text, false);
  const offsetOf = utf16Offsets(text);
  const html = decoder.decode(
    renderToHtml(parsedSource, { ...options, sourcePositions: true }, text),
  );
  if (!html.includes("<svg")) return [];
  // The composer asks on every key press, and most of the HTML is glyph paths.
  if (!RAW_HTML.test(text) && !DOLLAR_LINK.test(html)) {
    return Array.from(html.matchAll(SVG_POSITION), (match) => ({
      start: offsetOf(Number(match[1])),
      end: offsetOf(Number(match[2])),
    }));
  }
  return mathRanges(parse(text, options));
}

function mathRanges(tree: Root, linkStarts?: Set<number>) {
  const ranges: Array<{ start: number; end: number }> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a" && child.position) linkStarts?.add(child.position.start.offset!);
      if (child.tagName === "svg") {
        if (child.position) {
          ranges.push({ start: child.position.start.offset!, end: child.position.end.offset! });
        }
        continue;
      }
      visit(child);
    }
  };
  visit(tree);
  return ranges;
}

// Backslashes before a `*` are doubled too, or `\\*` would leave the `*` unescaped.
// The lookbehind starts each match at a run's first backslash, keeping long runs linear.
const escapeAsterisks = (text: string) => text.replace(/(?<!\\)(\\*)\*/g, "$1$1\\*");

/** Text whose emphasis is already resolved, for a Markdown preview: `*` stays literal, formulas stay math. */
export function escapeAsterisksOutsideMath(text: string): string {
  if (!text.includes("*")) return text;
  let escaped = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(text)) {
    escaped += escapeAsterisks(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  return escaped + escapeAsterisks(text.slice(from));
}

/**
 * Returns a short (<= 10 chars) private-use marker guaranteed not to occur anywhere in `text`,
 * in a single O(N) pass so repeated insertions stay O(N) in both time and space.
 */
function uniquePrivateMarker(text: string): string {
  if (!text.includes("\uE000")) return "\uE000";
  const used = new Set<number>();
  let i = text.indexOf("\uE000");
  while (i >= 0) {
    const limit = Math.min(text.length, i + 10);
    let parsed = 0;
    let digits = 0;
    for (let k = i + 1; k < limit; k++) {
      const code = text.charCodeAt(k);
      if (code === 0xe001) {
        if (digits > 0) used.add(parsed);
        break;
      }
      if (code >= 48 && code <= 57) {
        parsed = parsed * 36 + (code - 48);
        digits += 1;
      } else if (code >= 97 && code <= 122) {
        parsed = parsed * 36 + (code - 87);
        digits += 1;
      } else {
        break;
      }
    }
    i = text.indexOf("\uE000", i + 1);
  }
  for (let id = 0; ; id++) {
    if (!used.has(id)) return `\uE000${id.toString(36)}\uE001`;
  }
}

/** The HTML comments Words reads as raw HTML in `markdown`, not as code or text, as source offsets. */
export function markdownHtmlComments(
  markdown: string,
): Array<{ start: number; end: number; closed: boolean }> {
  const openers: number[] = [];
  const closers: number[] = [];
  const shortClosers: number[] = [];
  const events: Array<{
    readonly kind: "o" | "c" | "s";
    readonly pos: number;
    readonly id: number;
  }> = [];
  let nextOpen = markdown.indexOf("<!--");
  let nextClose = markdown.indexOf("-->");
  let i = 0;
  while (i < markdown.length) {
    if (nextOpen >= 0 && nextOpen < i) nextOpen = markdown.indexOf("<!--", i);
    if (nextClose >= 0 && nextClose < i) nextClose = markdown.indexOf("-->", i);
    if (nextOpen < 0 && nextClose < 0) break;
    if (nextOpen >= 0 && (nextClose < 0 || nextOpen <= nextClose)) {
      if (markdown.startsWith("<!-->", nextOpen)) {
        events.push({ kind: "s", pos: nextOpen + 5, id: shortClosers.length });
        shortClosers.push(nextOpen + 5);
        i = nextOpen + 5;
      } else if (markdown.startsWith("<!--->", nextOpen)) {
        events.push({ kind: "s", pos: nextOpen + 6, id: shortClosers.length });
        shortClosers.push(nextOpen + 6);
        i = nextOpen + 6;
      } else {
        events.push({ kind: "o", pos: nextOpen + 4, id: openers.length });
        openers.push(nextOpen);
        i = nextOpen + 4;
      }
    } else {
      events.push({ kind: "c", pos: nextClose, id: closers.length });
      closers.push(nextClose);
      i = nextClose + 3;
    }
  }
  if (openers.length === 0) return [];
  const mark = uniquePrivateMarker(markdown);
  // Marking openers, normal `-->` closers, and short `<!-->`/`<!--->` closers maps every real
  // unescaped closer in Words' HTML back to its exact source offset while ignoring escaped `--&gt;`.
  let marked = "";
  let from = 0;
  for (const ev of events) {
    marked += `${markdown.slice(from, ev.pos)}${mark}${ev.kind}${ev.id}${mark}`;
    from = ev.pos;
  }
  const html = decoder.decode(renderToHtml(marked + markdown.slice(from), { windowsPaths: true }));
  const openPrefix = `<!--${mark}o`;
  const closeMarkerPrefix = `${mark}c`;
  const shortMarkerPrefix = `${mark}s`;
  const ranges: Array<{ start: number; end: number; closed: boolean }> = [];
  let lastEnd = 0;
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const hit = html.indexOf(openPrefix, searchFrom);
    if (hit < 0) break;
    const numStart = hit + openPrefix.length;
    const numEnd = html.indexOf(mark, numStart);
    if (numEnd < 0) break;
    searchFrom = numEnd + mark.length;
    const openerIndex = Number(html.slice(numStart, numEnd));
    const start = openers[openerIndex];
    if (start === undefined || start < lastEnd) continue;
    const htmlClose = html.indexOf("-->", searchFrom);
    if (htmlClose < 0) {
      ranges.push({ start, end: markdown.length, closed: false });
      break;
    }
    let end = -1;
    let nextSearch = htmlClose + 3;
    const markEndPos = htmlClose - mark.length;
    if (markEndPos >= searchFrom && html.startsWith(mark, markEndPos)) {
      const scanFloor = Math.max(searchFrom, markEndPos - closeMarkerPrefix.length - 12);
      const cStart = html.indexOf(closeMarkerPrefix, scanFloor);
      if (cStart >= scanFloor && cStart < markEndPos) {
        const closerIdx = Number(html.slice(cStart + closeMarkerPrefix.length, markEndPos));
        const closerOffset = closers[closerIdx];
        if (closerOffset !== undefined && closerOffset >= start + 4) {
          end = closerOffset + 3;
        }
      }
    }
    if (end < 0 && html.startsWith(shortMarkerPrefix, nextSearch)) {
      const sNumStart = nextSearch + shortMarkerPrefix.length;
      const sNumEnd = html.indexOf(mark, sNumStart);
      if (sNumEnd > sNumStart) {
        const shortIdx = Number(html.slice(sNumStart, sNumEnd));
        const shortEnd = shortClosers[shortIdx];
        if (shortEnd !== undefined && shortEnd >= start + 4) {
          end = shortEnd;
          nextSearch = sNumEnd + mark.length;
        }
      }
    }
    if (end < 0) {
      ranges.push({ start, end: markdown.length, closed: false });
      break;
    }
    ranges.push({ start, end, closed: true });
    lastEnd = end;
    searchFrom = nextSearch;
  }
  return ranges;
}

export type FootnoteContainerStep =
  | { readonly kind: "quote" }
  | { readonly kind: "list"; readonly width: number };

export interface FootnoteDefCandidate {
  readonly label: string;
  readonly bracketOffset: number;
  readonly afterColonOffset: number;
  readonly afterColonCol: number;
  readonly containers: readonly FootnoteContainerStep[];
  readonly continuationPrefix: string;
}

function leadingWhitespaceColumns(
  line: string,
  start: number,
  startCol: number,
  pendingSpaces: number,
): { readonly next: number; readonly columns: number; readonly endCol: number } {
  let i = start;
  let columns = pendingSpaces;
  let col = startCol + pendingSpaces;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code === 32) {
      columns += 1;
      col += 1;
      i += 1;
    } else if (code === 9) {
      const step = 4 - (col % 4);
      columns += step;
      col += step;
      i += 1;
    } else {
      break;
    }
  }
  return { next: i, columns, endCol: col };
}

function advanceLeadingColumns(
  line: string,
  start: number,
  startCol: number,
  pendingSpaces: number,
  count: number,
): {
  readonly next: number;
  readonly col: number;
  readonly pendingSpaces: number;
} | null {
  let remaining = count;
  let pos = start;
  let col = startCol;
  let pending = pendingSpaces;
  if (pending > 0) {
    const take = Math.min(pending, remaining);
    pending -= take;
    col += take;
    remaining -= take;
  }
  while (pos < line.length && remaining > 0) {
    const code = line.charCodeAt(pos);
    if (code === 32) {
      remaining -= 1;
      col += 1;
      pos += 1;
    } else if (code === 9) {
      const step = 4 - (col % 4);
      if (step <= remaining) {
        remaining -= step;
        col += step;
        pos += 1;
      } else {
        col += remaining;
        pending = step - remaining;
        pos += 1;
        remaining = 0;
      }
    } else {
      return null;
    }
  }
  return remaining === 0 ? { next: pos, col, pendingSpaces: pending } : null;
}

function scanLinePrefixToOffset(
  line: string,
  fromPos: number,
  fromCol: number,
  fromQuoteDepth: number,
  fromQuoteStartCol: number,
  targetPos: number,
): {
  readonly col: number;
  readonly quoteDepth: number;
  readonly quoteStartCol: number;
} {
  let pos = fromPos;
  let col = fromCol;
  let quoteDepth = fromQuoteDepth;
  let quoteStartCol = fromQuoteStartCol;
  while (pos < targetPos && pos < line.length) {
    const code = line.charCodeAt(pos);
    if (code === 62) {
      quoteDepth += 1;
      col += 1;
      pos += 1;
      if (pos < targetPos && line.charCodeAt(pos) === 32) {
        col += 1;
        pos += 1;
        quoteStartCol = col;
      } else if (pos < targetPos && line.charCodeAt(pos) === 9) {
        const step = 4 - (col % 4);
        quoteStartCol = col + 1;
        col += step;
        pos += 1;
      } else {
        quoteStartCol = col;
      }
    } else if (code === 9) {
      col += 4 - (col % 4);
      pos += 1;
    } else {
      col += 1;
      pos += 1;
    }
  }
  return { col, quoteDepth, quoteStartCol };
}

function matchListMarker(
  line: string,
  pos: number,
  col: number,
  pendingSpaces: number,
): {
  readonly width: number;
  readonly next: number;
  readonly col: number;
  readonly pendingSpaces: number;
} | null {
  const ws = leadingWhitespaceColumns(line, pos, col, pendingSpaces);
  if (ws.columns >= 4 || ws.next >= line.length) return null;
  const p = ws.next;
  const ch = line[p]!;
  let markerLen = 0;
  if (ch === "-" || ch === "*" || ch === "+") {
    markerLen = 1;
  } else if (ch >= "0" && ch <= "9") {
    let d = p;
    while (d < line.length && d - p < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
    if (d < line.length && (line[d] === "." || line[d] === ")")) {
      markerLen = d - p + 1;
    }
  }
  if (markerLen === 0) return null;
  const afterMarkerPos = p + markerLen;
  const afterMarkerCol = ws.endCol + markerLen;
  const after = leadingWhitespaceColumns(line, afterMarkerPos, afterMarkerCol, 0);
  if (after.next === line.length) {
    return {
      width: ws.columns + markerLen + 1,
      next: after.next,
      col: after.endCol,
      pendingSpaces: 0,
    };
  }
  if (after.columns < 1) return null;
  if (after.columns <= 4) {
    return {
      width: ws.columns + markerLen + after.columns,
      next: after.next,
      col: after.endCol,
      pendingSpaces: 0,
    };
  }
  const oneCol = advanceLeadingColumns(line, afterMarkerPos, afterMarkerCol, 0, 1);
  if (oneCol === null) return null;
  return {
    width: ws.columns + markerLen + 1,
    next: oneCol.next,
    col: oneCol.col,
    pendingSpaces: oneCol.pendingSpaces,
  };
}

function matchLargestListIndentIdx(
  stack: readonly { readonly startLine: number; readonly contentCol: number }[],
  lineIdx: number,
  columns: number,
): number {
  if (stack.length === 0 || stack[0]!.contentCol > columns) return -1;
  let lo = 0;
  let hi = stack.length - 1;
  let matched = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = stack[mid]!;
    if (entry.contentCol <= columns) {
      if (entry.startLine < lineIdx) matched = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return matched;
}

export interface SelectionCodeBlockSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SelectionOffsetRange {
  readonly start: number;
  readonly end: number;
}

export interface MarkdownSelectionStructure {
  readonly codeBlocks: readonly SelectionCodeBlockSpan[];
  readonly links: readonly SelectionOffsetRange[];
  readonly images: readonly SelectionOffsetRange[];
  readonly listItems: readonly SelectionOffsetRange[];
  readonly listIndents: readonly (readonly (readonly number[])[] | undefined)[];
}

function selectionRenderOptions(math: boolean): RenderOptions {
  return {
    math,
    texDelimiters: math,
    autolinkBoundaries: true,
    cjk: true,
    singleTilde: true,
    leadingWhitespace: false,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
  };
}

function computeLineStarts(lines: readonly string[]): readonly number[] {
  const starts: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i]!.length + 1;
  }
  return starts;
}

function collectListIndentsFromItems(
  lines: readonly string[],
  lineStarts: readonly number[],
  rawItems: readonly SelectionOffsetRange[],
): readonly (readonly (readonly number[])[] | undefined)[] {
  const indents: Array<readonly (readonly number[])[] | undefined> = new Array(lines.length).fill(
    undefined,
  );
  if (rawItems.length === 0) return indents;

  // Compute each Words-parsed <li>'s starting line, blockquote depth, and content indent in O(N).
  const parsed: Array<{
    readonly start: number;
    readonly end: number;
    readonly startLine: number;
    readonly quoteDepth: number;
    readonly contentCol: number;
  }> = [];
  let scanLine = 0;
  let cachedLine = -1;
  let cachedPos = 0;
  let cachedCol = 0;
  let cachedQuoteDepth = 0;
  let cachedQuoteStartCol = 0;
  for (const item of rawItems) {
    while (scanLine + 1 < lines.length && lineStarts[scanLine + 1]! <= item.start) {
      scanLine += 1;
    }
    const line = lines[scanLine]!;
    const liPosInLine = item.start - lineStarts[scanLine]!;
    if (cachedLine !== scanLine || liPosInLine < cachedPos) {
      cachedLine = scanLine;
      cachedPos = 0;
      cachedCol = 0;
      cachedQuoteDepth = 0;
      cachedQuoteStartCol = 0;
    }
    const scanned = scanLinePrefixToOffset(
      line,
      cachedPos,
      cachedCol,
      cachedQuoteDepth,
      cachedQuoteStartCol,
      liPosInLine,
    );
    cachedPos = liPosInLine;
    cachedCol = scanned.col;
    cachedQuoteDepth = scanned.quoteDepth;
    cachedQuoteStartCol = scanned.quoteStartCol;
    const colsBeforeMarker = scanned.col - scanned.quoteStartCol;
    const marker = matchListMarker(line, liPosInLine, scanned.col, 0);
    if (marker === null) continue;
    parsed.push({
      start: item.start,
      end: item.end,
      startLine: scanLine,
      quoteDepth: scanned.quoteDepth,
      contentCol: colsBeforeMarker + marker.width,
    });
  }

  // Sweep lines once; match per-depth individual list widths only on footnote candidate lines.
  const activeByDepth = new Map<
    number,
    Array<{ readonly end: number; readonly startLine: number; readonly contentCol: number }>
  >();
  let itemIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineStart = lineStarts[i]!;
    const line = lines[i]!;
    const lineEnd = lineStart + line.length;

    if (line.includes("[^")) {
      let depthIndents: Array<readonly number[]> | null = null;
      let d = 0;
      let pPos = 0;
      let pCol = 0;
      let pPending = 0;
      while (true) {
        const stack = activeByDepth.get(d);
        if (stack !== undefined) {
          while (stack.length > 0 && stack.at(-1)!.end <= lineStart) stack.pop();
        }
        let ws = leadingWhitespaceColumns(line, pPos, pCol, pPending);
        if (stack !== undefined && stack.length > 0) {
          const matchedIdx = matchLargestListIndentIdx(stack, i, ws.columns);
          if (matchedIdx >= 0) {
            const totalWidth = stack[matchedIdx]!.contentCol;
            const stripped = advanceLeadingColumns(line, pPos, pCol, pPending, totalWidth);
            if (stripped !== null) {
              const widths: number[] = [];
              let prevCol = 0;
              for (let k = 0; k <= matchedIdx; k++) {
                const col = stack[k]!.contentCol;
                if (col > prevCol) {
                  widths.push(col - prevCol);
                  prevCol = col;
                }
              }
              depthIndents ??= [];
              while (depthIndents.length < d) depthIndents.push([]);
              depthIndents.push(widths);
              pPos = stripped.next;
              pCol = stripped.col;
              pPending = stripped.pendingSpaces;
              ws = leadingWhitespaceColumns(line, pPos, pCol, pPending);
            }
          }
        }
        if (ws.columns >= 4 || ws.next >= line.length || line[ws.next] !== ">") break;
        d += 1;
        pPos = ws.next + 1;
        pCol = ws.endCol + 1;
        pPending = 0;
        if (line[pPos] === " ") {
          pPos += 1;
          pCol += 1;
        } else if (line[pPos] === "\t") {
          const step = 4 - (pCol % 4);
          pPos += 1;
          pCol += 1;
          pPending = step - 1;
        }
      }
      if (depthIndents !== null) indents[i] = depthIndents;
    }

    while (itemIdx < parsed.length && parsed[itemIdx]!.start <= lineEnd) {
      const entry = parsed[itemIdx]!;
      itemIdx += 1;
      if (entry.end <= lineStart) continue;
      let depthStack = activeByDepth.get(entry.quoteDepth);
      if (depthStack === undefined) {
        depthStack = [];
        activeByDepth.set(entry.quoteDepth, depthStack);
      }
      while (depthStack.length > 0 && depthStack.at(-1)!.end <= lineStart) depthStack.pop();
      depthStack.push({
        end: entry.end,
        startLine: entry.startLine,
        contentCol: entry.contentCol,
      });
    }
  }
  return indents;
}

const FOOTNOTES_SECTION_TAG = '<section class="footnotes" data-footnotes>';

function findHtmlTagClose(html: string, start: number, limit: number): number {
  let i = start + 1;
  let quote = 0;
  while (i < limit) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseSourceposAttr(
  tag: string,
  offsetOf: (byte: number) => number,
  sourceLength: number,
): SelectionOffsetRange | null {
  const attr = 'data-sourcepos="';
  const idx = tag.indexOf(attr);
  if (idx < 0) return null;
  const valStart = idx + attr.length;
  const dash = tag.indexOf("-", valStart);
  const valEnd = tag.indexOf('"', valStart);
  if (dash <= valStart || valEnd <= dash + 1) return null;
  const startByte = Number(tag.slice(valStart, dash));
  const endByte = Number(tag.slice(dash + 1, valEnd));
  if (!Number.isFinite(startByte) || !Number.isFinite(endByte)) return null;
  const start = offsetOf(startByte);
  const end = Math.min(offsetOf(endByte), sourceLength);
  return start < sourceLength && end > start ? { start, end } : null;
}

function findRealFootnotesSectionStart(
  html: string,
  source: string,
  options: RenderOptions,
): number {
  const idx = html.lastIndexOf(FOOTNOTES_SECTION_TAG);
  if (idx < 0 || !html.trimEnd().endsWith("</section>")) return -1;
  if (options.escapeHtml || !/data-footnotes/i.test(source)) return idx;
  const escapedHtml = decoder.decode(
    renderToHtml(source, { ...options, escapeHtml: true }, source),
  );
  return escapedHtml.includes(FOOTNOTES_SECTION_TAG) ? idx : -1;
}

/**
 * Scans Words' `escapeHtml: true` body HTML (already sliced before `<section data-footnotes>`),
 * where every `<pre>`, `<a>`, `<img>`, and `<li>` tag is guaranteed to be Words-generated rather
 * than spoofed raw HTML or unclosed raw tags.
 */
function scanEscapedBodyHtmlSpans(
  bodyHtml: string,
  offsetOf: (byte: number) => number,
  sourceLength: number,
): {
  readonly codeBlocks: SelectionCodeBlockSpan[];
  readonly links: SelectionOffsetRange[];
  readonly images: SelectionOffsetRange[];
  readonly listItems: SelectionOffsetRange[];
} {
  const codeBlocks: SelectionCodeBlockSpan[] = [];
  const links: SelectionOffsetRange[] = [];
  const images: SelectionOffsetRange[] = [];
  const listItems: SelectionOffsetRange[] = [];

  const limit = bodyHtml.length;
  let i = 0;
  let noPreClose = false;
  while (i < limit) {
    const lt = bodyHtml.indexOf("<", i);
    if (lt < 0) break;
    const gt = findHtmlTagClose(bodyHtml, lt, limit);
    if (gt < 0) break;
    const tag = bodyHtml.slice(lt, gt + 1);
    i = gt + 1;

    if (!tag.includes('data-sourcepos="')) continue;
    const range = parseSourceposAttr(tag, offsetOf, sourceLength);
    if (range === null) continue;

    if (tag.startsWith("<pre ") && !noPreClose) {
      const codeOpenEnd = bodyHtml.indexOf(">", i);
      const closeIdx = bodyHtml.indexOf("</code></pre>", i);
      if (closeIdx < 0) {
        noPreClose = true;
      } else if (codeOpenEnd >= 0 && closeIdx >= codeOpenEnd) {
        const text = decode(bodyHtml.slice(codeOpenEnd + 1, closeIdx));
        codeBlocks.push({ ...range, text });
        i = closeIdx + "</code></pre>".length;
      }
    } else if (tag.startsWith("<a ")) {
      // Only record the link's own offset range; keep scanning inside so nested <img> spans are collected.
      links.push(range);
    } else if (tag.startsWith("<img ")) {
      images.push(range);
    } else if (tag.startsWith("<li ")) {
      listItems.push(range);
    }
  }
  return { codeBlocks, links, images, listItems };
}

function renderSourceHtmlForSelection(
  markdown: string,
  options: RenderOptions,
): {
  readonly html: string;
  readonly offsetOf: (byte: number) => number;
  readonly preparedSource: string;
} {
  const escaped =
    options.math && markdown.includes("$")
      ? escapeFileLinkDollars(markdown, (links) => mathRanges(parse(markdown, options), links))
      : null;
  const source = escaped ? escaped.source : markdown;
  const preparedSource = options.texDelimiters
    ? markdownWithWholeDisplayMath(source, false)
    : source;
  const utf16 = utf16Offsets(source);
  const offsetOf = escaped ? (byte: number) => escaped.toOriginal(utf16(byte)) : utf16;
  const html = decoder.decode(
    renderToHtml(preparedSource, { ...options, sourcePositions: true }, markdown),
  );
  return { html, offsetOf, preparedSource };
}

function extractSelectionStructureFromEscapedHtml(
  escapedHtml: string,
  offsetOf: (byte: number) => number,
  sourceLength: number,
  lines: readonly string[],
): MarkdownSelectionStructure {
  const fnStart = escapedHtml.lastIndexOf(FOOTNOTES_SECTION_TAG);
  const bodyHtml =
    fnStart >= 0 && escapedHtml.trimEnd().endsWith("</section>")
      ? escapedHtml.slice(0, fnStart)
      : escapedHtml;
  const scanned = scanEscapedBodyHtmlSpans(bodyHtml, offsetOf, sourceLength);
  const lineStarts = computeLineStarts(lines);
  const listIndents = collectListIndentsFromItems(lines, lineStarts, scanned.listItems);
  return {
    codeBlocks: scanned.codeBlocks,
    links: scanned.links,
    images: scanned.images,
    listItems: scanned.listItems,
    listIndents,
  };
}

/**
 * Extracts Words-exact code blocks, links, images, and list indents from `escapeHtml: true` HTML
 * (linear O(N), immune to spoofed raw HTML `data-sourcepos`). Appends `extraDefinitions` past EOF.
 */
export function markdownSelectionStructure(
  normalizedMarkdown: string,
  options: { readonly math?: boolean; readonly extraDefinitions?: readonly string[] } = {},
): MarkdownSelectionStructure {
  const extra =
    options.extraDefinitions !== undefined && options.extraDefinitions.length > 0
      ? `\n\n${options.extraDefinitions.join("\n")}`
      : "";
  const full = normalizedMarkdown + extra;
  const renderOptions: RenderOptions = {
    ...selectionRenderOptions(options.math === true),
    escapeHtml: true,
  };
  const { html, offsetOf } = renderSourceHtmlForSelection(full, renderOptions);
  return extractSelectionStructureFromEscapedHtml(
    html,
    offsetOf,
    normalizedMarkdown.length,
    normalizedMarkdown.split("\n"),
  );
}

/**
 * Linear (non-regex) scanner recognizing a candidate `[^label]:` definition line at top level,
 * on a list continuation line (`enclosingListIndent`), or nested inside blockquotes/lists with
 * CommonMark 4-column tab stops.
 */
export function scanFootnoteDefCandidate(
  line: string,
  enclosingListIndents?: readonly (readonly number[])[],
): FootnoteDefCandidate | null {
  let pos = 0;
  let col = 0;
  let pendingSpaces = 0;
  const containers: FootnoteContainerStep[] = [];
  let continuationPrefix = "";
  let quoteDepth = 0;
  let appliedEnclosingAtDepth = -1;

  while (pos < line.length) {
    const enclosingWidths =
      appliedEnclosingAtDepth < quoteDepth ? enclosingListIndents?.[quoteDepth] : undefined;
    if (enclosingWidths !== undefined && enclosingWidths.length > 0) {
      let totalWidth = 0;
      for (const w of enclosingWidths) totalWidth += w;
      const stripped = advanceLeadingColumns(line, pos, col, pendingSpaces, totalWidth);
      if (stripped !== null) {
        for (const w of enclosingWidths) {
          containers.push({ kind: "list", width: w });
        }
        continuationPrefix += " ".repeat(totalWidth);
        pos = stripped.next;
        col = stripped.col;
        pendingSpaces = stripped.pendingSpaces;
      }
      appliedEnclosingAtDepth = quoteDepth;
    }

    const ws = leadingWhitespaceColumns(line, pos, col, pendingSpaces);
    if (ws.columns >= 4 || ws.next >= line.length) return null;
    const p = ws.next;
    const ch = line[p]!;

    if (ch === ">") {
      containers.push({ kind: "quote" });
      continuationPrefix += `${" ".repeat(ws.columns)}> `;
      quoteDepth += 1;
      pos = p + 1;
      col = ws.endCol + 1;
      pendingSpaces = 0;
      if (line[pos] === " ") {
        pos += 1;
        col += 1;
      } else if (line[pos] === "\t") {
        const step = 4 - (col % 4);
        pos += 1;
        col += 1;
        pendingSpaces = step - 1;
      }
      continue;
    }

    if (ch === "-" || ch === "*" || ch === "+") {
      const afterMarker = leadingWhitespaceColumns(line, p + 1, ws.endCol + 1, 0);
      if (afterMarker.columns >= 1 && afterMarker.columns <= 4 && afterMarker.next < line.length) {
        const width = ws.columns + 1 + afterMarker.columns;
        containers.push({ kind: "list", width });
        continuationPrefix += " ".repeat(width);
        pos = afterMarker.next;
        col = afterMarker.endCol;
        pendingSpaces = 0;
        appliedEnclosingAtDepth = quoteDepth;
        continue;
      }
      break;
    }

    if (ch >= "0" && ch <= "9") {
      let d = p;
      while (d < line.length && d - p < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
      if (d < line.length && (line[d] === "." || line[d] === ")")) {
        const markerLen = d - p + 1;
        const afterMarker = leadingWhitespaceColumns(line, d + 1, ws.endCol + markerLen, 0);
        if (
          afterMarker.columns >= 1 &&
          afterMarker.columns <= 4 &&
          afterMarker.next < line.length
        ) {
          const width = ws.columns + markerLen + afterMarker.columns;
          containers.push({ kind: "list", width });
          continuationPrefix += " ".repeat(width);
          pos = afterMarker.next;
          col = afterMarker.endCol;
          pendingSpaces = 0;
          appliedEnclosingAtDepth = quoteDepth;
          continue;
        }
      }
      break;
    }

    break;
  }

  const ws = leadingWhitespaceColumns(line, pos, col, pendingSpaces);
  if (ws.columns >= 4) return null;
  const p = ws.next;
  if (line[p] !== "[" || line[p + 1] !== "^") return null;
  let j = p + 2;
  while (j < line.length) {
    const ch = line[j]!;
    if (ch === "\\") {
      if (j + 1 >= line.length) return null;
      j += 2;
      continue;
    }
    if (ch === "]" || ch === "[" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      break;
    }
    j += 1;
  }
  if (j === p + 2 || line[j] !== "]" || line[j + 1] !== ":") return null;
  return {
    label: line.slice(p + 2, j),
    bracketOffset: p,
    afterColonOffset: j + 2,
    afterColonCol: ws.endCol + (j + 2 - p),
    containers,
    continuationPrefix,
  };
}

function stripOneSeparatorColumn(rest: string, startCol: number): string {
  if (rest.startsWith(" ")) return rest.slice(1);
  if (rest.startsWith("\t")) {
    const step = 4 - (startCol % 4);
    return " ".repeat(step - 1) + rest.slice(1);
  }
  return rest;
}

interface FootnoteRenderSignature {
  readonly bodyRefs: readonly string[];
  readonly items: readonly {
    readonly refs: readonly string[];
    readonly backrefs: readonly string[];
    readonly text: string;
    readonly resolvedLine: number | null;
  }[];
}

function collectFootnoteSignature(
  tree: Root,
  mark?: string,
  lineCount?: number,
): FootnoteRenderSignature {
  const bodyRefs: string[] = [];
  const collectRefs = (node: Root | Element, out: string[], skipFootnotes: boolean) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (
        skipFootnotes &&
        child.tagName === "section" &&
        child.properties.dataFootnotes !== undefined
      ) {
        continue;
      }
      if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
        out.push(String(child.properties.href ?? ""));
      } else {
        collectRefs(child, out, skipFootnotes);
      }
    }
  };
  const collectBackrefs = (node: Element, out: string[]) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a" && child.properties.dataFootnoteBackref !== undefined) {
        out.push(String(child.properties.href ?? ""));
      } else {
        collectBackrefs(child, out);
      }
    }
  };

  collectRefs(tree, bodyRefs, true);

  const section = tree.children.find(
    (child): child is Element =>
      isElement(child, "section") && child.properties.dataFootnotes !== undefined,
  );
  const list = section?.children.find((child): child is Element => isElement(child, "ol"));
  if (!list) return { bodyRefs, items: [] };

  const items: FootnoteRenderSignature["items"][number][] = [];
  for (const child of list.children) {
    if (!isElement(child, "li")) continue;
    const refs: string[] = [];
    const backrefs: string[] = [];
    collectRefs(child, refs, false);
    collectBackrefs(child, backrefs);
    let rawText = textOf(child);
    let resolvedLine: number | null = null;
    if (mark !== undefined && lineCount !== undefined) {
      const start = rawText.indexOf(mark);
      if (start >= 0) {
        const numStart = start + mark.length;
        const end = rawText.indexOf(mark, numStart);
        if (end >= 0) {
          const parsed = Number(rawText.slice(numStart, end));
          if (Number.isInteger(parsed) && parsed >= 0 && parsed < lineCount) {
            resolvedLine = parsed;
            rawText = rawText.slice(0, start) + rawText.slice(end + mark.length);
          }
        }
      }
    }
    items.push({
      refs,
      backrefs,
      text: rawText.replace(/\s+/g, " ").trim(),
      resolvedLine,
    });
  }
  return { bodyRefs, items };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function collectBodyFootnoteRefsFromHtml(html: string, limit: number): readonly string[] {
  const refs: string[] = [];
  let i = 0;
  while (i < limit) {
    const tagStart = html.indexOf("<a ", i);
    if (tagStart < 0 || tagStart >= limit) break;
    const tagEnd = findHtmlTagClose(html, tagStart, limit);
    if (tagEnd < 0) break;
    const tag = html.slice(tagStart, tagEnd + 1);
    if (tag.includes("data-footnote-ref")) {
      const hrefAttr = 'href="';
      const hrefIdx = tag.indexOf(hrefAttr);
      if (hrefIdx >= 0) {
        const valStart = hrefIdx + hrefAttr.length;
        const valEnd = tag.indexOf('"', valStart);
        if (valEnd > valStart) refs.push(tag.slice(valStart, valEnd));
      }
    }
    i = tagEnd + 1;
  }
  return refs;
}

function collectFootnoteSignatureFromHtml(
  html: string,
  source: string,
  options: RenderOptions,
  mark?: string,
  lineCount?: number,
): FootnoteRenderSignature {
  const fnStart = findRealFootnotesSectionStart(html, source, options);
  if (fnStart < 0) return { bodyRefs: [], items: [] };
  const bodyRefs = collectBodyFootnoteRefsFromHtml(html, fnStart);
  const fnTree = tokenize(html.slice(fnStart), () => 0).root;
  const sig = collectFootnoteSignature(fnTree, mark, lineCount);
  return { bodyRefs, items: sig.items };
}

/**
 * Returns, in rendered `<section data-footnotes> > ol > li` order, the 0-based source line index
 * of the winning footnote definition Words actually renders for each item, verified against an
 * unmodified Words render with the same options (`math`, directives, etc.). Returns `null` if the
 * probe perturbs footnote structure or citation order so callers never attach a comment to the wrong line.
 */
export function markdownRenderedFootnoteLines(
  markdown: string,
  math = false,
): ReadonlyArray<number | null> | null {
  if (!markdown.includes("[^")) return [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const renderOptions = selectionRenderOptions(math);
  const actualRender = renderSourceHtmlForSelection(normalized, renderOptions);
  const actualFnStart = findRealFootnotesSectionStart(
    actualRender.html,
    actualRender.preparedSource,
    renderOptions,
  );
  if (actualFnStart < 0) return [];
  const actualSig = collectFootnoteSignatureFromHtml(
    actualRender.html,
    actualRender.preparedSource,
    renderOptions,
  );
  if (actualSig.items.length === 0) return [];

  const escapedHtml = decoder.decode(
    renderToHtml(
      actualRender.preparedSource,
      { ...renderOptions, escapeHtml: true, sourcePositions: true },
      normalized,
    ),
  );
  const structure = extractSelectionStructureFromEscapedHtml(
    escapedHtml,
    actualRender.offsetOf,
    normalized.length,
    lines,
  );
  const lineStarts = computeLineStarts(lines);
  const candidates: Array<FootnoteDefCandidate | null> = new Array(lines.length).fill(null);
  let foundAny = false;
  let codeIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineStart = lineStarts[i]!;
    const line = lines[i]!;
    if (!line.includes("[^")) continue;
    const cand = scanFootnoteDefCandidate(line, structure.listIndents[i]);
    if (cand === null) continue;
    const bracketPos = lineStart + cand.bracketOffset;
    while (
      codeIdx < structure.codeBlocks.length &&
      structure.codeBlocks[codeIdx]!.end <= bracketPos
    ) {
      codeIdx += 1;
    }
    const activeCode = structure.codeBlocks[codeIdx];
    if (activeCode !== undefined && activeCode.start <= bracketPos && activeCode.end > bracketPos) {
      continue;
    }
    candidates[i] = cand;
    foundAny = true;
  }
  if (!foundAny) return [];

  const mark = uniquePrivateMarker(normalized);
  const probeLines = lines.slice();
  for (let i = 0; i < lines.length; i++) {
    const cand = candidates[i];
    if (!cand) continue;
    const line = lines[i]!;
    const token = `${mark}${i}${mark}`;
    const head = line.slice(0, cand.afterColonOffset);
    const rest = line.slice(cand.afterColonOffset);
    const trimmedRest = rest.trimStart();
    if (trimmedRest.length === 0) {
      // An ATX heading ends on this line with no blank line, preserving HTML blocks and next-line code.
      probeLines[i] = `${head} # ${token}`;
      continue;
    }
    const afterSep = stripOneSeparatorColumn(rest, cand.afterColonCol);
    const afterSepCols = leadingWhitespaceColumns(afterSep, 0, cand.afterColonCol + 1, 0).columns;
    const nextBlock = afterSepCols >= 4 ? " ".repeat(afterSepCols) + trimmedRest : trimmedRest;
    // Place the marker on its own ATX heading line so any line-0 block syntax (reference defs,
    // empty lists, HTML blocks, indented code) preserves its exact parsing semantics.
    probeLines[i] = `${head} # ${token}\n${cand.continuationPrefix}    ${nextBlock}`;
  }

  const probeRender = renderSourceHtmlForSelection(probeLines.join("\n"), renderOptions);
  const probeSig = collectFootnoteSignatureFromHtml(
    probeRender.html,
    probeRender.preparedSource,
    renderOptions,
    mark,
    lines.length,
  );
  if (
    !sameStringArray(actualSig.bodyRefs, probeSig.bodyRefs) ||
    actualSig.items.length !== probeSig.items.length
  ) {
    return null;
  }
  for (let i = 0; i < actualSig.items.length; i++) {
    const actual = actualSig.items[i]!;
    const probe = probeSig.items[i]!;
    if (
      !sameStringArray(actual.refs, probe.refs) ||
      !sameStringArray(actual.backrefs, probe.backrefs) ||
      actual.text !== probe.text
    ) {
      return null;
    }
  }
  return probeSig.items.map((item) => item.resolvedLine);
}

const footnoteRefAnchor = (node: Element) => {
  const [sup] = node.children;
  return isElement(sup, "sup") && isElement(sup.children[0], "a") ? sup.children[0] : undefined;
};

/** Labels of the footnotes `markdown` defines, in quotes and lists too, as Words reads them. */
export function markdownFootnoteLabels(markdown: string): string[] {
  const candidates = new Map<string, string>();
  for (const match of markdown.matchAll(/\[\^((?:[^\s\\[\]]|\\.)+)\]:/g)) {
    const key = match[1]!.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, match[1]!);
  }
  const labels = [...candidates.values()];
  if (labels.length === 0) return [];
  // Each label is cited in its own paragraph ahead of the text; it links only when defined.
  const probe = `${labels.map((label) => `[^${label}]`).join("\n\n")}\n\n`;
  const paragraphs = parse(probe + markdown.replace(/^\uFEFF/, ""), { windowsPaths: true })
    .children.filter((child) => isElement(child, "p"))
    .slice(0, labels.length);
  return labels.filter((_, index) => {
    const paragraph = paragraphs[index];
    return (
      paragraph !== undefined &&
      footnoteRefAnchor(paragraph)?.properties.dataFootnoteRef !== undefined
    );
  });
}

/** The labels `markdown` cites, in order and once per citation, when `labels` are defined. */
export function markdownFootnoteCitations(markdown: string, labels: readonly string[]): string[] {
  if (labels.length === 0 || !markdown.includes("[^")) return [];
  const stubs = labels.map((label, index) => `[^${label}]: ${index}`).join("\n");
  const tree = parse(`${stubs}\n\n<!-- -->\n\n${markdown}`, { windowsPaths: true });
  const numbers: string[] = [];
  const labelByNumber = new Map<string, string>();
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const id = typeof child.properties.id === "string" ? child.properties.id : "";
      if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
        numbers.push(String(child.properties.href).replace(/^#fn-/, ""));
      } else if (child.tagName === "li" && id.startsWith("fn-")) {
        const text = child.children.find((item) => isElement(item, "p"))?.children[0];
        const label = text?.type === "text" ? labels[Number(text.value.trim())] : undefined;
        if (label !== undefined) labelByNumber.set(id.slice(3), label);
      } else visit(child);
    }
  };
  visit(tree);
  return numbers.flatMap((number) => labelByNumber.get(number) ?? []);
}

/**
 * The first definition of each label in `markdown`, as one line of Markdown. Words decides which
 * `[label]:` text defines one: each label is looked up before the text so an unclosed trailing
 * block cannot consume the lookups.
 */
export function markdownReferenceDefinitions(markdown: string): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
    // A label wrapped inside a blockquote continues after `>` prefixes, which may also be text.
    for (const raw of [match[1]!, match[1]!.replace(/(\r\n?|\n)(?:[ \t]*>)+/g, "$1")]) {
      const label = raw.replace(/[ \t\r\n\f\v]+/g, " ");
      const key = label.replace(/^ | $/g, "").toLowerCase();
      if (key !== "" && !labels.has(key)) labels.set(key, label);
    }
  }
  if (labels.size === 0) return [];
  let probe = "";
  const lookups = new Map<number, string>();
  for (const label of labels.values()) {
    lookups.set(probe.length, label);
    probe += `[${label}]\n\n`;
  }
  probe += markdown.replace(/^\uFEFF/, "");
  const definitions: string[] = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const label = lookups.get(child.position?.start.offset ?? -1);
      if (
        child.tagName === "a" &&
        label !== undefined &&
        child.properties.dataFootnoteRef === undefined
      ) {
        const href = String(child.properties.href ?? "")
          .replace(/&/g, "&amp;")
          .replace(/[<>\\\n]/g, encodeURIComponent);
        const title = child.properties.title;
        definitions.push(
          `[${label}]: <${href}>${typeof title === "string" ? ` "${title.replace(/\s+/g, " ").replace(/["\\]/g, "\\$&").replace(/&/g, "&amp;")}"` : ""}`,
        );
      } else visit(child);
    }
  };
  visit(parse(probe, { windowsPaths: true }));
  return definitions;
}

const FOOTNOTE_PROBE_OPTIONS: RenderOptions = {
  ...selectionRenderOptions(false),
  escapeHtml: true,
};

function openPrefixForContainers(containers: readonly FootnoteContainerStep[]): string {
  let out = "";
  let contSoFar = "";
  for (const step of containers) {
    if (step.kind === "quote") {
      out += "> ";
      contSoFar += "> ";
      continue;
    }
    let remaining = step.width;
    while (remaining > 0) {
      // Preserve each real CommonMark list level's exact width (2..17) so partial-indent
      // continuations see identical container boundaries; put 15..17-col markers with leading
      // spaces on a continuation line so those spaces cannot merge with an outer list marker.
      if (remaining <= 17) {
        if (remaining <= 4) {
          out += `-${" ".repeat(Math.max(1, remaining - 1))}`;
        } else if (remaining <= 11) {
          out += `${"1".repeat(remaining - 2)}. `;
        } else if (remaining <= 14) {
          out += `111111111.${" ".repeat(remaining - 10)}`;
        } else {
          const lead = remaining - 14;
          if (contSoFar.length > 0) out += `x\n${contSoFar}\n${contSoFar}`;
          out += `${" ".repeat(lead)}111111111.    `;
        }
        contSoFar += " ".repeat(remaining);
        remaining = 0;
      } else {
        const chunk = remaining - 11 === 1 ? 10 : 11;
        out += `${"1".repeat(chunk - 2)}. `;
        contSoFar += " ".repeat(chunk);
        remaining -= chunk;
      }
    }
  }
  return out;
}

function contPrefixForContainers(containers: readonly FootnoteContainerStep[]): string {
  let out = "";
  for (const step of containers) {
    out += step.kind === "quote" ? "> " : " ".repeat(step.width);
  }
  return out;
}

function createFootnoteBodyProbe(
  firstBodyLine: string,
  probeLines: readonly string[],
  containers: readonly FootnoteContainerStep[] = [],
): (count: number) => boolean {
  const joinedBody =
    probeLines.length > 0 ? `${firstBodyLine}\n${probeLines.join("\n")}` : firstBodyLine;
  const mark = uniquePrivateMarker(joinedBody);
  const lineEnds: number[] = new Array(probeLines.length + 1);
  lineEnds[0] = firstBodyLine.length;
  for (let i = 0; i < probeLines.length; i++) {
    lineEnds[i + 1] = lineEnds[i]! + 1 + probeLines[i]!.length;
  }
  const label = `p${mark}`;
  const sentinel = `${mark} ${mark}`;
  const openPrefix = openPrefixForContainers(containers);
  const contPrefix = contPrefixForContainers(containers);
  const prefix = `[^${label}]\n\n${openPrefix}[^${label}]:${firstBodyLine.length > 0 ? " " : ""}`;
  const suffix = `\n${contPrefix}\n${contPrefix}    ${sentinel}`;
  return (count: number) => {
    const html = decoder.decode(
      renderToHtml(
        `${prefix}${joinedBody.slice(0, lineEnds[count]!)}${suffix}`,
        FOOTNOTE_PROBE_OPTIONS,
      ),
    );
    const fnIdx = html.lastIndexOf('<section class="footnotes" data-footnotes>');
    return fnIdx >= 0 && html.indexOf(sentinel, fnIdx) >= 0;
  };
}

/**
 * Returns whether Words keeps all of `probeLines` inside a footnote definition whose first line is
 * `firstBodyLine` (using `escapeHtml: true` so raw HTML cannot spoof `<section data-footnotes>`).
 */
export function footnoteAcceptsBodyWithWords(
  firstBodyLine: string,
  probeLines: readonly string[],
  containers: readonly FootnoteContainerStep[] = [],
): boolean {
  return createFootnoteBodyProbe(firstBodyLine, probeLines, containers)(probeLines.length);
}

/**
 * Finds the exact prefix length in `[0, probeLines.length]` that Words keeps inside a footnote
 * definition, given the sorted 0-based indices `breakCandidates` of non-blank `< 4`-column lines
 * (the only lines that can terminate an open footnote early) where `breakCandidates[0]` already
 * passed `footnoteAcceptsBodyWithWords`.
 */
export function resolveFootnoteBodyLengthWithWords(
  firstBodyLine: string,
  probeLines: readonly string[],
  breakCandidates: readonly number[],
  hintCandidateIdx = -1,
  containers: readonly FootnoteContainerStep[] = [],
): number {
  const probeInside = createFootnoteBodyProbe(firstBodyLine, probeLines, containers);
  if (probeInside(probeLines.length)) return probeLines.length;
  if (
    hintCandidateIdx >= 1 &&
    hintCandidateIdx < breakCandidates.length &&
    probeInside(breakCandidates[hintCandidateIdx - 1]! + 1) &&
    !probeInside(breakCandidates[hintCandidateIdx]! + 1)
  ) {
    return breakCandidates[hintCandidateIdx]!;
  }
  let lo = 1;
  let hi = breakCandidates.length - 1;
  let firstFail = probeLines.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (probeInside(breakCandidates[mid]! + 1)) {
      lo = mid + 1;
    } else {
      firstFail = breakCandidates[mid]!;
      hi = mid - 1;
    }
  }
  return firstFail;
}
