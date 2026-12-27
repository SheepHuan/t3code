import { describe, expect, it } from "vite-plus/test";

import { markdownHtmlComments, markdownRenderedFootnoteLines } from "~/markdown/wordsHast";
import {
  lineAtSearchableOffset,
  visibleFootnoteSource,
  visibleMarkdownProjection,
  visibleMarkdownSource,
} from "./markdownSelectionSource";
import {
  EMPTY_FIND_SEARCH,
  type FindSearch,
  stepFindMatch,
  withActiveFindMatch,
} from "./RenderedMarkdownFind.logic";

const START = { row: 0, occurrence: 0 };

describe("rendered Markdown find", () => {
  it("steps through rows in both directions and wraps at the ends", () => {
    const search: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      indexed: [2, 0, 3000],
      active: { row: 0, occurrence: 1 },
    };
    expect(stepFindMatch(search, 1, 3)).toEqual({ row: 2, occurrence: 0 });
    expect(stepFindMatch(search, -1, 3)).toEqual({ row: 0, occurrence: 0 });
    expect(stepFindMatch({ ...search, active: START }, -1, 3)).toEqual({
      row: 2,
      occurrence: 2999,
    });
    expect(stepFindMatch({ ...search, active: { row: 2, occurrence: 2999 } }, 1, 3)).toEqual(START);
  });

  it("keeps the active match in a row outside the DOM while the file is counted again", () => {
    // Rows 2 and 3 are mounted. Row 1 holds the active match and has no count yet.
    const recount: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      measured: new Map([
        [2, 1],
        [3, 1],
      ]),
      active: { row: 1, occurrence: 0 },
    };
    expect(withActiveFindMatch(recount, { row: 2, occurrence: 0 }, 5, false).active).toEqual({
      row: 1,
      occurrence: 0,
    });
    const counted = { ...recount, indexed: [1, 1, 1, 1, 1] };
    expect(withActiveFindMatch(counted, START, 5, true).active).toEqual({ row: 1, occurrence: 0 });
  });

  it("moves the active match when its row lost the match or is gone", () => {
    const active = { row: 1, occurrence: 0 };
    const removed: FindSearch = { ...EMPTY_FIND_SEARCH, indexed: [1, 0, 1], active };
    expect(withActiveFindMatch(removed, START, 3, true).active).toEqual({ row: 2, occurrence: 0 });
    const shorter: FindSearch = { ...EMPTY_FIND_SEARCH, indexed: [1], active };
    expect(withActiveFindMatch(shorter, START, 1, true).active).toEqual(START);
    const pastEnd: FindSearch = { ...shorter, indexed: [1, 1], active: { row: 2, occurrence: 0 } };
    expect(withActiveFindMatch(pastEnd, START, 2, true).active).toEqual(START);
    // Row 1 lost its match while rows 2 to 4 are outside the DOM and not counted yet.
    const recount: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      measured: new Map([
        [0, 1],
        [1, 0],
      ]),
      active,
    };
    const measured = withActiveFindMatch(recount, START, 5, false);
    const counted = { ...measured, indexed: [1, 0, 0, 1, 0] };
    expect(withActiveFindMatch(counted, START, 5, true).active).toEqual({ row: 3, occurrence: 0 });
  });
});

describe("visibleMarkdownSource", () => {
  it("stays linear on repeated unclosed delimiters, deep lists, and U+2028/U+2029 line separators", () => {
    const literalAdversarial = [
      "](".repeat(32_000),
      "](a ".repeat(32_000),
      '](a "'.repeat(32_000),
      "![".repeat(32_000),
      "<a ".repeat(32_000),
      '<a "'.repeat(32_000),
      '<a x="'.repeat(32_000),
      "<a " + 'a=" <a b=" '.repeat(4_000) + "!",
      "`".repeat(32_000) + "a`",
      "][".repeat(32_000),
      "-".repeat(32_000) + "\u2028x",
    ];
    for (const sample of literalAdversarial) {
      const projected = visibleMarkdownSource(sample);
      expect(projected).toBe(sample);
      expect(projected.split("\n")).toHaveLength(1);
    }
    for (const sample of [
      "<?".repeat(16_000) + "\n\n?>",
      "<![CDATA[".repeat(8_000) + "\n\n]]>",
      "<!A".repeat(16_000) + "\n\n>",
    ]) {
      const projected = visibleMarkdownSource(sample);
      expect(projected).toBe(sample);
      expect(projected.split("\n")).toHaveLength(3);
    }
    // Opening fence lines render no visible text, and scan linearly even with U+2028/U+2029.
    expect(visibleMarkdownSource("`".repeat(32_000))).toBe("");
    expect(visibleMarkdownSource("`".repeat(32_000) + "\u2028x")).toBe("");
    expect(visibleMarkdownSource("`".repeat(32_000) + "\u2029x")).toBe("");
    // Deeply nested lists followed by long whitespace list markers stay linear.
    const deepList = "- ".repeat(32_768) + "x\n-" + " ".repeat(32_768) + "x";
    const deepListLines = visibleMarkdownSource(deepList).split("\n");
    expect(deepListLines).toHaveLength(2);
    expect(deepListLines[0]?.endsWith("x")).toBe(true);
    expect(deepListLines[1]?.endsWith("x")).toBe(true);
    // Unclosed HTML comment masks to EOF linearly, and footnote definitions strip linearly.
    expect(visibleMarkdownSource("<!--".repeat(32_000))).toBe("");
    expect(visibleMarkdownSource("[^a]:" + " ".repeat(32_000) + "\u2028x")).toBe("");
    expect(visibleMarkdownSource("[^a]:" + " ".repeat(32_000) + "\u2029x")).toBe("");
    expect(markdownRenderedFootnoteLines("[^a]:" + " ".repeat(32_000) + "\u2028x")).toEqual([]);
    // Many inline links on a single line stay strictly O(N) without backward newline rescans.
    expect(visibleMarkdownProjection("[x](u)".repeat(16_000)).searchable).toBe(
      "[x]".repeat(16_000),
    );
    // Private-use marker generation stays O(N) in time and space even when input floods `\uE000`.
    const puaPrefix = "\uE000".repeat(16_384) + "\n\n";
    expect(markdownHtmlComments(puaPrefix + "<!--".repeat(16_384))).toEqual([
      { start: puaPrefix.length, end: puaPrefix.length + 16_384 * 4, closed: false },
    ]);
    expect(markdownRenderedFootnoteLines(puaPrefix + "[^a]: a\n".repeat(16_384))).toEqual([]);
  });

  it("preserves escaped backticks, link-contained backticks, invalid ref defs, and tab stops", () => {
    expect(visibleMarkdownSource("``a ` b`` and `A &amp; B`")).toBe("``a ` b`` and `A &amp; B`");
    expect(visibleMarkdownSource("\\` and `A &amp; B`")).toBe("` and `A &amp; B`");
    expect(visibleMarkdownSource("\\``A &amp; B`")).toBe("``A &amp; B`");
    expect(visibleMarkdownSource("[x](https://a.com/`b) and `A &amp; B`")).toBe(
      "[x] and `A &amp; B`",
    );
    expect(visibleMarkdownSource("arr[0][1]")).toBe("arr[0][1]");
    expect(visibleMarkdownSource("arr[0][1]\n\n[1]:")).toBe("arr[0][1]\n\n[1]:");
    expect(visibleMarkdownSource("[x]: /ok\n\n[x]: foo\\ bar")).toBe("\n\n[x]: foo\\ bar");
    expect(visibleMarkdownSource("    A &amp; B")).toBe("A &amp; B");
    expect(visibleMarkdownSource("  \tA &amp; B")).toContain("A &amp; B");
    expect(visibleMarkdownSource(">  \tA &amp; B")).toBe(">  \tA & B");
    expect(visibleMarkdownSource("[Read][ABC]\n\n[ABC]: https://example.com\n\nA&#66;C")).toBe(
      "[Read]\n\n\n\nABC",
    );
    // Multiline links with code spans or nested images keep every line at its original line index,
    // while `searchable` normalizes inline code newlines/continuations to spaces with exact line maps.
    const multiCodeProj = visibleMarkdownProjection(
      "[a `b\nc` **target**](https://example.com)\n\nb c target",
    );
    expect(multiCodeProj.source).toBe("[a `b\nc` **target**]\n\nb c target");
    expect(multiCodeProj.searchable).toBe("[a `b c` **target**]\n\nb c target");
    expect(lineAtSearchableOffset(multiCodeProj, multiCodeProj.searchable.indexOf("b c"))).toBe(0);
    expect(lineAtSearchableOffset(multiCodeProj, multiCodeProj.searchable.indexOf("b c") + 2)).toBe(
      1,
    );
    expect(lineAtSearchableOffset(multiCodeProj, multiCodeProj.searchable.indexOf("target"))).toBe(
      1,
    );
    const quotedCodeProj = visibleMarkdownProjection("> `b\n>   c` **target**\n\nb c target");
    expect(quotedCodeProj.searchable).toBe("> `b c` **target**\n\nb c target");
    expect(
      lineAtSearchableOffset(quotedCodeProj, quotedCodeProj.searchable.indexOf("target")),
    ).toBe(1);
    const lazyQuotedCodeProj = visibleMarkdownProjection("> `a\nb\n> c` **target**");
    expect(lazyQuotedCodeProj.searchable).toBe("> `a b c` **target**");
    expect(
      lineAtSearchableOffset(lazyQuotedCodeProj, lazyQuotedCodeProj.searchable.indexOf("target")),
    ).toBe(2);
    expect(visibleMarkdownProjection("> `a\n>     \n> c` **target**").searchable).toBe(
      "> `a\n>     \n> c` **target**",
    );
    const quotedBracketLinkProj = visibleMarkdownProjection(
      "> [a `b\n> ]c` **target**](https://example.com)\n\nb ]c target",
    );
    expect(quotedBracketLinkProj.searchable).toBe("> [a `b ]c` **target**]\n\nb ]c target");
    expect(
      lineAtSearchableOffset(
        quotedBracketLinkProj,
        quotedBracketLinkProj.searchable.indexOf("target"),
      ),
    ).toBe(1);
    const listQuoteCodeProj = visibleMarkdownProjection("- > `b\n  > c` **target**\n\nb c target");
    expect(listQuoteCodeProj.searchable).toBe("- > `b c` **target**\n\nb c target");
    expect(
      lineAtSearchableOffset(listQuoteCodeProj, listQuoteCodeProj.searchable.indexOf("b c")),
    ).toBe(0);
    expect(
      lineAtSearchableOffset(listQuoteCodeProj, listQuoteCodeProj.searchable.indexOf("b c") + 2),
    ).toBe(1);
    expect(
      lineAtSearchableOffset(listQuoteCodeProj, listQuoteCodeProj.searchable.indexOf("target")),
    ).toBe(1);
    const lazyAfterLinkProj = visibleMarkdownProjection(
      "> a\n[x](url) `b\n> c` **target**\n\nb c target",
    );
    expect(lazyAfterLinkProj.searchable).toBe("> a\n[x] `b c` **target**\n\nb c target");
    expect(
      lineAtSearchableOffset(lazyAfterLinkProj, lazyAfterLinkProj.searchable.indexOf("target")),
    ).toBe(2);
    expect(visibleMarkdownSource('[1 <em\fx="]"> **target**</em>](url)')).toBe("[1  **target**]");
    expect(visibleMarkdownSource('> [a <span\n> title="]"> **target**</span>](url)')).toBe(
      "> [a \n **target**]",
    );
    const orderedQuoteCodeProj = visibleMarkdownProjection(
      '1. a\n2. > `b\n   > c` **target**\n\n> [r]: u "b c target"',
    );
    expect(orderedQuoteCodeProj.searchable).toBe("1. a\n2. > `b c` **target**\n\n");
    expect(
      lineAtSearchableOffset(orderedQuoteCodeProj, orderedQuoteCodeProj.searchable.indexOf("b c")),
    ).toBe(1);
    expect(
      lineAtSearchableOffset(
        orderedQuoteCodeProj,
        orderedQuoteCodeProj.searchable.indexOf("b c") + 2,
      ),
    ).toBe(2);
    expect(
      lineAtSearchableOffset(
        orderedQuoteCodeProj,
        orderedQuoteCodeProj.searchable.indexOf("target"),
      ),
    ).toBe(2);
    const deepNestedCodeProj = visibleMarkdownProjection("- > - - > `b\n  >     > c`");
    expect(deepNestedCodeProj.searchable).toBe("- > - - > `b c`");
    expect(
      lineAtSearchableOffset(deepNestedCodeProj, deepNestedCodeProj.searchable.indexOf("b c")),
    ).toBe(0);
    expect(
      lineAtSearchableOffset(deepNestedCodeProj, deepNestedCodeProj.searchable.indexOf("b c") + 2),
    ).toBe(1);
    expect(
      visibleMarkdownSource('1. a\n2. > [a <span\n   > title="]"> **target**</span>](url)'),
    ).toBe("1. a\n2. > [a \n **target**]");
    expect(visibleMarkdownSource("**target**\n\n> [a]: target")).toBe("**target**\n\n");
    expect(visibleMarkdownSource('**target**\n\n[a]: url "foo\ntarget"')).toBe("**target**\n\n\n");
    expect(visibleMarkdownSource("**target**\n\n[^a b]: target")).toBe("**target**\n\n");
    expect(visibleMarkdownSource('**target**\n\n> [a]: url "foo\n> target"')).toBe(
      "**target**\n\n\n",
    );
    expect(visibleMarkdownSource("**target**\n\n[a\nb]: target")).toBe("**target**\n\n\n");
    const tabMixedProj = visibleMarkdownProjection(
      '> - > `b\n>\t  > c` **target**\n\n> [r]: u "foo\nb c target"',
    );
    expect(tabMixedProj.searchable).toBe("> - > `b c` **target**\n\n\n");
    expect(lineAtSearchableOffset(tabMixedProj, tabMixedProj.searchable.indexOf("b c"))).toBe(0);
    expect(lineAtSearchableOffset(tabMixedProj, tabMixedProj.searchable.indexOf("b c") + 2)).toBe(
      1,
    );
    expect(lineAtSearchableOffset(tabMixedProj, tabMixedProj.searchable.indexOf("target"))).toBe(1);
    expect(visibleMarkdownSource('**target**\n\n> [a]: url "foo\ntarget"')).toBe(
      "**target**\n\n\n",
    );
    expect(visibleMarkdownSource("**target**\n\n> [a\nb]: target")).toBe("**target**\n\n\n");
    expect(visibleMarkdownSource("**target**\n\n> [a]:\ntarget")).toBe("**target**\n\n\n");
    expect(visibleMarkdownSource('**target**\n\n[a]: url\n    "target"')).toBe("**target**\n\n\n");
    // Insufficient list indent before `>` opens an independent blockquote instead of a ref-def title.
    expect(visibleMarkdownSource('- > > [a]: u\n> "**1**"\n1. item')).toBe('\n> "**1**"\n1. item');
    expect(visibleMarkdownSource('- > > [a]: u\n> "**target**"')).toBe('\n> "**target**"');
    expect(visibleMarkdownSource('- > [a]: u\n  > "**1**"')).toBe("\n");
    expect(visibleMarkdownSource('- > [a]: u\n > "**1**"')).toBe('\n > "**1**"');
    expect(visibleMarkdownSource('1. > [a]: u\n   > "**1**"')).toBe("\n");
    expect(visibleMarkdownSource('1. > [a]: u\n  > "**1**"')).toBe('\n  > "**1**"');
    expect(visibleMarkdownSource('- - > [a]: u\n    > "**1**"')).toBe("\n");
    expect(visibleMarkdownSource('- - > [a]: u\n  > "**1**"')).toBe('\n  > "**1**"');
    expect(visibleMarkdownSource('-\n  > [a]: u\n> "**1**"\n1. item')).toBe(
      '-\n\n> "**1**"\n1. item',
    );
    expect(visibleMarkdownSource('- x\n\n  > [a]: u\n> "**1**"\n1. item')).toBe(
      '- x\n\n\n> "**1**"\n1. item',
    );
    expect(visibleMarkdownSource('-\n\n  > [a]: u\n> "**1**"\n1. item')).toBe("-\n\n\n\n1. item");
    expect(visibleMarkdownSource('> -\n>   > [a]: u\n> > "**1**"')).toBe('> -\n\n> > "**1**"');
    expect(visibleMarkdownSource('> -\n>   > [a]: u\n> "**1**"')).toBe("> -\n\n");
    expect(visibleMarkdownSource('> - x\n>\n>   > [a]: u\n> > "**1**"')).toBe(
      '> - x\n>\n\n> > "**1**"',
    );
    // Leaf block breaks (headings, HRs) close enclosing lists at the same level, while fenced
    // code blocks inside nested list+blockquote containers preserve still-matching list indents.
    expect(visibleMarkdownSource('- x\n# h\n  > [a]: u\n> "1"\n1')).toBe("- x\n# h\n\n\n1");
    expect(
      visibleMarkdownSource('- - > - ~~~\n    >   ~~~\n    >   > [a]: u\n    > > "**1**"\n1. item'),
    ).toBe('- - > - \n\n\n    > > "**1**"\n1. item');
    // Wider sibling list items replace narrower siblings, and bare `>` closes outer lists.
    expect(visibleMarkdownSource('- x\n-  # h\n   > [a]: u\n  > "**1**"\n1. item')).toBe(
      '- x\n-  # h\n\n  > "**1**"\n1. item',
    );
    expect(visibleMarkdownSource('- x\n>\n  > [a]: u\n> "1"\n1')).toBe("- x\n>\n\n\n1");
    expect(visibleMarkdownSource('> - x\n>\n>\n>   > [a]: u\n> > "**1**"')).toBe(
      '> - x\n>\n>\n\n> > "**1**"',
    );
    // Closing an outer list via a bare `>` or diverged `>` also clears lists attached inside it.
    expect(visibleMarkdownSource('- > - x\n>\n>   > [a]: u\n> > "1"\n1')).toBe("- > - x\n>\n\n\n1");
    expect(visibleMarkdownSource('- > - x\n> -   y\n>     > [a]: u\n>   > "**1**"\n1. item')).toBe(
      '- > - x\n> -   y\n\n>   > "**1**"\n1. item',
    );
    // Setext heading underlines (`===`, `=`, `-`, `--`) and single-line HTML blocks end the block
    // so immediately following hidden link definitions are masked (while lazy `===` stays prose).
    expect(visibleMarkdownSource('Title\n===\n[a]: x "A &amp; B"\nA & B')).toBe(
      "Title\n===\n\nA & B",
    );
    expect(visibleMarkdownSource('Title\n=\n[a]: x "A &amp; B"\nA & B')).toBe("Title\n=\n\nA & B");
    expect(visibleMarkdownSource('Title\n-\n[a]: x "A &amp; B"\nA & B')).toBe("Title\n-\n\nA & B");
    expect(visibleMarkdownSource('Title\n--\n[a]: x "A &amp; B"\nA & B')).toBe(
      "Title\n--\n\nA & B",
    );
    expect(visibleMarkdownSource('> Title\n> ===\n> [a]: x "A &amp; B"\n> A & B')).toBe(
      "> Title\n> ===\n\n> A & B",
    );
    expect(visibleMarkdownSource('- Title\n  ===\n  [a]: x "A &amp; B"\n  A & B')).toBe(
      "- Title\n  ===\n\n  A & B",
    );
    expect(visibleMarkdownSource('> Title\n===\n[a]: x "A &amp; B"\nA & B')).toBe(
      '> Title\n===\n[a]: x "A & B"\nA & B',
    );
    expect(visibleMarkdownSource('[a]: u\n---\n[b]: v "A &amp; B"\nA & B')).toBe("\n---\n\nA & B");
    // Pseudo-Setext after a consumed ref def becomes a plain paragraph: container breaks start fresh
    // ref defs, a second `===`/`---` promotes it to a real Setext heading, and same-paragraph `[b]` stays visible.
    expect(visibleMarkdownSource('[a]: u\n===\n> [b]: v "A &amp; B"\n> A & B')).toBe(
      "\n===\n\n> A & B",
    );
    expect(visibleMarkdownSource('[a]: u\n===\n- [b]: v "A &amp; B"\n  A & B')).toBe(
      "\n===\n\n  A & B",
    );
    expect(visibleMarkdownSource('[a]: u\n===\n[b]: v "A &amp; B"\nA & B')).toBe(
      '\n===\n[b]: v "A & B"\nA & B',
    );
    expect(visibleMarkdownSource('[a]: u\n===\n===\n[b]: v "A &amp; B"\nA & B')).toBe(
      "\n===\n===\n\nA & B",
    );
    expect(visibleMarkdownSource('[a]: u\n===\n===\n===\n[b]: v "A &amp; B"\nA & B')).toBe(
      '\n===\n===\n===\n[b]: v "A & B"\nA & B',
    );
    expect(visibleMarkdownSource('[a]: u\n===\n---\n[b]: v "A &amp; B"\nA & B')).toBe(
      "\n===\n---\n\nA & B",
    );
    expect(visibleMarkdownSource('> [a]: u\n> ===\n> ===\n> [b]: v "A &amp; B"\n> A & B')).toBe(
      "\n> ===\n> ===\n\n> A & B",
    );
    expect(visibleMarkdownSource('- [a]: u\n  ===\n  ===\n  [b]: v "A &amp; B"\n  A & B')).toBe(
      "\n  ===\n  ===\n\n  A & B",
    );
    expect(visibleMarkdownSource('> [a]: u\n===\n> ===\n> [b]: v "A &amp; B"\n> A & B')).toBe(
      "\n===\n> ===\n\n> A & B",
    );
    expect(visibleMarkdownSource('[a]: u\n    [b]: v "A &amp; B"\nA & B')).toBe("\n\nA & B");
    expect(visibleMarkdownSource('[a]:\n===\n[b]: v "A &amp; B"\nA & B')).toBe(
      "[a]:\n===\n\nA & B",
    );
    expect(visibleMarkdownSource('[a]: u\n"t\n===\n"\n[b]: v "A &amp; B"\nA & B')).toBe(
      '\n"t\n===\n"\n[b]: v "A & B"\nA & B',
    );
    expect(visibleMarkdownSource('<?php ?>\n[a]: x "A &amp; B"\nA & B')).toBe("\n\nA & B");
    expect(visibleMarkdownSource('<!DOCTYPE html>\n[a]: x "A &amp; B"\nA & B')).toBe("\n\nA & B");
    // Multiline CommonMark HTML blocks (Types 1–7) and their container exits re-open ref defs cleanly.
    expect(visibleMarkdownSource('[a]: u\n===\n<pre>\nx\n</pre>\n[b]: v "A &amp; B"\nA & B')).toBe(
      "\n===\n\nx\n\n\nA & B",
    );
    expect(visibleMarkdownSource('<script>\nx\n</script>\n[b]: v "A &amp; B"\nA & B')).toBe(
      "<script>\nx\n</script>\n\nA & B",
    );
    expect(visibleMarkdownSource('<?php\nx\n?>\n[b]: v "A &amp; B"\nA & B')).toBe("\n\n\n\nA & B");
    expect(visibleMarkdownSource('<![CDATA[\nx\n]]>\n[b]: v "A &amp; B"\nA & B')).toBe(
      "\n\n\n\nA & B",
    );
    expect(visibleMarkdownSource('<!DOCTYPE\nhtml>\n[b]: v "A &amp; B"\nA & B')).toBe(
      "\n\n\nA & B",
    );
    expect(visibleMarkdownSource('> <pre>\n> x\n> </pre>\n> [b]: v "A &amp; B"\n> A & B')).toBe(
      "> \n> x\n> \n\n> A & B",
    );
    expect(visibleMarkdownSource('> <pre>\n> x\n[b]: v "A &amp; B"\nA & B')).toBe(
      "> \n> x\n\nA & B",
    );
    expect(visibleMarkdownSource('- <pre>\n\n  </pre>\n  [b]: v "A &amp; B"\n  A & B')).toBe(
      "- \n\n  \n\n  A & B",
    );
    expect(visibleMarkdownSource('<div>\n[b]: v "A &amp; B"\n</div>\nA & B')).toBe(
      '\n[b]: v "A & B"\n\nA & B',
    );
    expect(visibleMarkdownSource('<span>\n[b]: v "A &amp; B"\n</span>\nA & B')).toBe(
      '\n[b]: v "A & B"\n\nA & B',
    );
    expect(visibleMarkdownSource('foo <!--\nx\n-->\n[b]: v "A &amp; B"\nA & B')).toBe(
      'foo \n\n\n[b]: v "A & B"\nA & B',
    );
    expect(visibleMarkdownSource('> <!--\n> x\n> -->\n> [b]: v "A &amp; B"\n> A & B')).toBe(
      "> \n\n\n\n> A & B",
    );
    // Unclosed HTML comments stop at their enclosing HTML block / container exit, footnotes respect
    // HTML block boundaries, and GFM tagfiltered tags (`script`, `style`, `textarea`, etc.) stay verbatim.
    expect(visibleMarkdownSource("> <!--\n> x\nvisible")).toBe("> \n\nvisible");
    expect(visibleMarkdownSource("> <!--\n> x\nvisible\n> <!--\n> y\nafter")).toBe(
      "> \n\nvisible\n> \n\nafter",
    );
    expect(visibleMarkdownSource('<script>\nconst s = "<!--";\n</script>\nvisible')).toBe(
      '<script>\nconst s = "\n\nvisible',
    );
    expect(visibleMarkdownSource("<div>\n<!--\nvisible\n</div>\n\nnext")).toBe("\n\n\n\n\nnext");
    expect(visibleMarkdownSource("<pre>\n[^a]: visible\n</pre>\nnext")).toBe(
      "\n[^a]: visible\n\nnext",
    );
    expect(visibleMarkdownSource("[^a]: note\n<pre>\nx\n</pre>\nnext")).toBe("\n\nx\n\nnext");
    expect(visibleMarkdownSource("[^a]: note\n<div>\nx\n</div>\n\nnext")).toBe("\n\nx\n\n\nnext");
    expect(visibleMarkdownSource("[^a]: note\n<span>\nx\n</span>\n\nnext")).toBe("\n\n\n\n\nnext");
    expect(visibleMarkdownSource("words <script>hi</script> end")).toBe(
      "words <script>hi</script> end",
    );
    expect(visibleMarkdownSource("words <style>hi</style> end")).toBe(
      "words <style>hi</style> end",
    );
    expect(visibleMarkdownSource("words <textarea>hi</textarea> end")).toBe(
      "words <textarea>hi</textarea> end",
    );
    expect(visibleMarkdownSource('[a <script title="]">hi</script>](https://example.com)')).toBe(
      '[a <script title="]">hi</script>]',
    );
    // Footnote indented HTML blocks close paragraph continuation; unclosed comments stop at post-prefix
    // `<`/`>`; GFM tagfiltered attributes and HTML block bodies preserve backslashes without unescaping.
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    <pre>example</pre>\nnext")).toBe(
      "ref[^a]\n\n\n\nnext",
    );
    expect(visibleFootnoteSource("ref[^a]\n\n[^a]: note\n    <pre>example</pre>\nnext", 2)).toBe(
      "note\nexample",
    );
    expect(visibleMarkdownSource("> <!--\n> <b>visible</b>\nnext")).toBe("> \nvisible\nnext");
    expect(
      visibleMarkdownSource('<script>\nconst s = "<!--";\nconst ok = a > b;\n</script>\nvisible'),
    ).toBe('<script>\nconst s = "\n b;\n</script>\nvisible');
    expect(visibleMarkdownSource('words <script data-pattern="\\d+\\.\\d+">hi</script> end')).toBe(
      'words <script data-pattern="\\d+\\.\\d+">hi</script> end',
    );
    expect(visibleMarkdownSource("<script>\nconst a = /\\./;\n</script>\nend")).toBe(
      "<script>\nconst a = /\\./;\n</script>\nend",
    );
    expect(visibleMarkdownSource("words <script>const a = /\\./;</script> end")).toBe(
      "words <script>const a = /./;</script> end",
    );
    // Footnote deep-indented paragraph continuations, unclosed fences, nested container leaf blocks,
    // and unclosed comments before fenced/prose `-->` all match Words' rendered structure.
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n        extra\nnext")).toBe(
      "ref[^a]\n\n\n\n",
    );
    expect(visibleFootnoteSource("ref[^a]\n\n[^a]: note\n        extra\nnext", 2)).toBe(
      "note\n    extra\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    ~~~\n    log\nnext")).toBe(
      "ref[^a]\n\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    > # h\nnext")).toBe(
      "ref[^a]\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    - # h\nnext")).toBe(
      "ref[^a]\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    > <pre>ok</pre>\nnext")).toBe(
      "ref[^a]\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    > text\nnext")).toBe(
      "ref[^a]\n\n\n\n",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    > title\n    > ===\nnext")).toBe(
      "ref[^a]\n\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    2. # h\nnext")).toBe(
      "ref[^a]\n\n\n\n",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: note\n    +\nnext")).toBe("ref[^a]\n\n\n\n");
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: > note\n    >     extra\nnext")).toBe(
      "ref[^a]\n\n\n\n",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: a | b\n    --- | ---\nnext")).toBe(
      "ref[^a]\n\n\n\nnext",
    );
    expect(visibleMarkdownSource("ref[^a]\n\n[^a]: [x]: url\nnext")).toBe("ref[^a]\n\n\n");
    expect(visibleMarkdownSource("> <!--\n> x\nvisible\n\n~~~\n-->\n~~~")).toBe(
      "> \n\nvisible\n\n\n-->\n",
    );
    expect(visibleMarkdownSource("> <!--\n> x\nvisible\n\nfoo --> bar")).toBe(
      "> \n\nvisible\n\nfoo --> bar",
    );
    expect(markdownHtmlComments("> <!--\nvisible -->")).toEqual([
      { start: 2, end: 18, closed: false },
    ]);
    expect(visibleMarkdownSource("> <!--\nvisible -->")).toBe("> \nvisible -->");
    expect(markdownHtmlComments("<!-- ok -->")).toEqual([{ start: 0, end: 11, closed: true }]);
    expect(visibleMarkdownSource("<!-- ok -->")).toBe("");
    expect(
      visibleMarkdownSource("> <!--\n> x\nvisible\n\n~~~\n-->\n~~~\n\n<!-->\n\nvisible2"),
    ).toBe("> \n\n\n\n\n\n\n\n\n\nvisible2");
    // Alternating lazy/indented footnote continuations stay O(N).
    const alternatingFootnote =
      "ref[^a]\n\n[^a]: note\n" + "lazy\n    indented\n".repeat(4_000) + "\nafter";
    expect(visibleMarkdownSource(alternatingFootnote).endsWith("\n\nafter")).toBe(true);
    // Large comment batches keep `htmlBlockCursor` O(N) across chunks.
    const manyComments = "<!-- x -->\n\n".repeat(16_000) + "target";
    expect(visibleMarkdownSource(manyComments).endsWith("\n\ntarget")).toBe(true);
    // Large definition/footnote batches must not overflow the JS argument stack when merging spans.
    const manyRefs = "[a]: u\n".repeat(150_000) + "A & B";
    expect(visibleMarkdownSource(manyRefs).endsWith("\nA & B")).toBe(true);
    const manyFootnotes = "[^a]: x\n".repeat(150_000) + "\nA & B";
    expect(visibleMarkdownSource(manyFootnotes).endsWith("\n\nA & B")).toBe(true);
    const listCodeProj = visibleMarkdownProjection("- `b\n    c` **target**\n\nb c target");
    expect(listCodeProj.searchable).toBe("- `b c` **target**\n\nb c target");
    expect(lineAtSearchableOffset(listCodeProj, listCodeProj.searchable.indexOf("target"))).toBe(1);
    expect(visibleMarkdownSource("[![alt\nmore](image)hello](url)")).toBe("[\nhello]");
    expect(visibleMarkdownSource("[1 <n < 10](<https://example.com>)")).toBe("[1 <n < 10]");
    expect(visibleMarkdownSource("[1 <n ](https://example.com) and x > y")).toBe(
      "[1 <n ] and x > y",
    );
    expect(visibleMarkdownSource("[1 <?php ] ?> y](https://example.com)")).toBe("[1  y]");
    expect(visibleMarkdownSource("[1 <![CDATA[ ] ]]> y](https://example.com)")).toBe("[1  y]");
    expect(visibleMarkdownSource("[1 <!DOCTYPE ]> y](https://example.com)")).toBe("[1  y]");
    expect(visibleMarkdownSource("[1 <https://a.com/]>](https://example.com)")).toBe(
      "[1 https://a.com/]]",
    );
    // Spoofed raw HTML data-sourcepos tags and short HTML comments cannot corrupt real code/list spans.
    expect(
      visibleMarkdownSource(
        '<pre data-sourcepos="36-67"></pre>\n\n    A &amp; B\n    A &amp;amp; B',
      ),
    ).toBe("\n\nA &amp; B\nA &amp;amp; B");
    expect(visibleMarkdownSource("<!-->\n\n    A &amp; B\n    A &amp;amp; B")).toBe(
      "<!-->\n\nA &amp; B\nA &amp;amp; B",
    );
    expect(visibleMarkdownSource("<!--->\n\n    A &amp; B\n    A &amp;amp; B")).toBe(
      "<!--->\n\nA &amp; B\nA &amp;amp; B",
    );
    expect(
      markdownRenderedFootnoteLines(
        '- item\n\n    [^a]: same\n\ntext[^a]\n\n<li data-sourcepos="0-22">text</li>',
      ),
    ).toEqual([2]);
    // Unclosed raw HTML data-sourcepos tags before a footnote section stay strictly O(N).
    const unclosedRawTags =
      "hello[^n]\n\n<div>\n" +
      '<a data-sourcepos="0-1">'.repeat(8_192) +
      "\n</div>\n\n[^n]:\n\n        foot";
    expect(markdownRenderedFootnoteLines(unclosedRawTags)).toEqual([6]);
    expect(visibleMarkdownSource(unclosedRawTags).split("\n")).toHaveLength(9);
    // Fence inside list followed by indented code, nested list fence, and hr/comment/quote list breaks.
    expect(
      visibleMarkdownSource("- ~~~\n  foo\n  ~~~\n\n      A &amp; B\n      A &amp;amp; B"),
    ).toBe("- \nfoo\n\n\n  A &amp; B\nA &amp;amp; B");
    expect(visibleMarkdownSource("- - ~~~txt A &amp;amp; B\n    A &amp; B\n    ~~~")).toBe(
      "- - \nA &amp; B\n",
    );
    expect(visibleMarkdownSource("- item\n* * *\n\n    [^a]: same")).toBe(
      "- item\n* * *\n\n[^a]: same",
    );
    expect(visibleMarkdownSource("- item\n<!-- end -->\n\n    [^a]: same")).toBe(
      "- item\n\n\n[^a]: same",
    );
    expect(visibleMarkdownSource("- item\n> quote\n\n    [^a]: same")).toBe(
      "- item\n> quote\n\n[^a]: same",
    );
  });

  it("resolves rendered footnote definitions across comments, blockquotes, lists, HTML blocks, and math", () => {
    const outOfOrder = "Intro[^1] then [^2]\n\n[^2]: hello\n\n[^1]: hello";
    expect(markdownRenderedFootnoteLines(outOfOrder)).toEqual([4, 2]);
    expect(visibleFootnoteSource(outOfOrder, 4)).toBe("hello");
    expect(visibleFootnoteSource(outOfOrder, 2)).toBe("hello");

    const commented = "Intro[^a]\n\n<!--\n[^a]: hello\n-->\n\n[^a]: hello";
    expect(markdownRenderedFootnoteLines(commented)).toEqual([6]);
    expect(visibleFootnoteSource(commented, 6)).toBe("hello");

    const quoted = "Intro[^a]\n\n> [^a]: hello\n\n[^a]: hello";
    expect(markdownRenderedFootnoteLines(quoted)).toEqual([2]);
    expect(visibleFootnoteSource(quoted, 2)).toBe("hello");

    const listContinuation = "Intro[^a]\n\n- item\n\n    [^a]: hello\n\n[^a]: second";
    expect(markdownRenderedFootnoteLines(listContinuation)).toEqual([4]);
    expect(visibleFootnoteSource(listContinuation, 4)).toBe("hello");

    const listWithInlineFence =
      "Intro[^a]\n\n- ~~~\n  foo\n  ~~~\n\n- item\n\n    [^a]: hello\n\n[^a]: second";
    expect(markdownRenderedFootnoteLines(listWithInlineFence)).toEqual([8]);
    expect(visibleFootnoteSource(listWithInlineFence, 8)).toBe("hello");

    const listEndedByHeading = "- item\n# heading\n\n    [^a]: same\n\n~~~txt [^a]: same\nfoo\n~~~";
    expect(visibleMarkdownSource(listEndedByHeading)).toBe(
      "- item\n# heading\n\n[^a]: same\n\n\nfoo\n",
    );

    const spaceTabFootnote = "Intro[^a]\n\n[^a]: \tA &amp; B";
    expect(markdownRenderedFootnoteLines(spaceTabFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(spaceTabFootnote, 2)).toBe("A & B");

    const inlineTabFootnote = "ref[^a]\n\n[^a]: foo\tbar";
    expect(markdownRenderedFootnoteLines(inlineTabFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(inlineTabFootnote, 2)).toBe("foo\tbar");

    const refDefFirstLineFootnote = "ref[^a]\n\n[^a]: [x]: url\nnext";
    expect(markdownRenderedFootnoteLines(refDefFirstLineFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(refDefFirstLineFootnote, 2)).toBe("\nnext");

    const quotedRefDefFootnote = "> ref[^a]\n>\n> [^a]: [x]: url\n> next";
    expect(markdownRenderedFootnoteLines(quotedRefDefFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(quotedRefDefFootnote, 2)).toBe("\nnext");
    const listQuotedRefDefFootnote = "- ref[^a]\n\n  > [^a]: [x]: url\n  > next\n> outside";
    expect(markdownRenderedFootnoteLines(listQuotedRefDefFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(listQuotedRefDefFootnote, 2)).toBe("\nnext");
    expect(visibleMarkdownSource(listQuotedRefDefFootnote)).toBe("- ref[^a]\n\n\n\n> outside");
    const inlineListQuoteFootnote = "ref[^a]\n\n- > [^a]: [x]: url\n  > next";
    expect(markdownRenderedFootnoteLines(inlineListQuoteFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(inlineListQuoteFootnote, 2)).toBe("\nnext");
    expect(visibleMarkdownSource(inlineListQuoteFootnote)).toBe("ref[^a]\n\n\n");
    const deepNestedContainerFootnote = "ref[^a]\n\n- > - > [^a]: [x]: url\n  >   > next";
    expect(markdownRenderedFootnoteLines(deepNestedContainerFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(deepNestedContainerFootnote, 2)).toBe("\nnext");
    const listQuoteInnerOrderedListFootnote = "- x\n  > 10. ref[^a]\n  >\n  >     [^a]: next";
    expect(markdownRenderedFootnoteLines(listQuoteInnerOrderedListFootnote)).toEqual([3]);
    expect(visibleFootnoteSource(listQuoteInnerOrderedListFootnote, 3)).toBe("next");
    expect(visibleMarkdownSource(listQuoteInnerOrderedListFootnote)).toBe(
      "- x\n  > 10. ref[^a]\n  >\n",
    );
    const sameLineListQuoteInnerOrderedFootnote =
      "- > 10. ref[^a]\n  >\n  >     [^a]: [x]: url\n  >     next";
    expect(markdownRenderedFootnoteLines(sameLineListQuoteInnerOrderedFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(sameLineListQuoteInnerOrderedFootnote, 2)).toBe("\nnext");
    const wideListQuoteInnerListFootnote =
      "100. x\n     > 10. ref[^a]\n     >\n     >     [^a]: next";
    expect(markdownRenderedFootnoteLines(wideListQuoteInnerListFootnote)).toEqual([3]);
    expect(visibleFootnoteSource(wideListQuoteInnerListFootnote, 3)).toBe("next");
    const cumulative17IndentFootnote =
      "- > 111111. 1234567. ref[^a]\n  >\n  > " + " ".repeat(17) + "[^a]: **first**\n`**`";
    expect(markdownRenderedFootnoteLines(cumulative17IndentFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(cumulative17IndentFootnote, 2)).toBe("**first**\n`**`");
    const cumulative18IndentFootnote =
      "- > 1111111. 1234567. ref[^a]\n  >\n  > " + " ".repeat(18) + "[^a]: **first**\n`**`";
    expect(markdownRenderedFootnoteLines(cumulative18IndentFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(cumulative18IndentFootnote, 2)).toBe("**first**\n`**`");
    const cumulative30IndentFootnote =
      "- > 11111111. 11111111. 11111111. ref[^a]\n  >\n  > " + " ".repeat(30) + "[^a]: first\nnext";
    expect(markdownRenderedFootnoteLines(cumulative30IndentFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(cumulative30IndentFootnote, 2)).toBe("first\nnext");
    // Individual list level boundaries (6+6 vs 10+2) must stay intact for partial-indent lines.
    const splitBoundaryFootnote =
      "1111. 1111. ref[^a]\n\n" + " ".repeat(12) + "[^a]: **first**\n" + " ".repeat(10) + "- `**`";
    expect(markdownRenderedFootnoteLines(splitBoundaryFootnote)).toEqual([2]);
    expect(visibleFootnoteSource(splitBoundaryFootnote, 2)).toBe("**first**\n- `**`");
    // Leading-space wide inner list marker (6 + 17 = 23) stays distinct from outer list marker.
    const wideLeadingSpaceInnerList =
      "1111. x\n\n" +
      " ".repeat(6) +
      "   111111111.    ref[^a]\n\n" +
      " ".repeat(23) +
      "[^a]: first\n" +
      " ".repeat(10) +
      "- next";
    expect(markdownRenderedFootnoteLines(wideLeadingSpaceInnerList)).toEqual([4]);
    expect(visibleFootnoteSource(wideLeadingSpaceInnerList, 4)).toBe("first\n- next");
    const lazyAcrossQuoteFootnote = "ref[^a]\n\n- > [^a]: note\nnext";
    expect(visibleFootnoteSource(lazyAcrossQuoteFootnote, 2)).toBe("note\nnext");
    expect(visibleMarkdownSource(lazyAcrossQuoteFootnote)).toBe("ref[^a]\n\n\n");
    const emptyListFirstLineFootnote = "ref[^a]\n\n[^a]: -\nnext";
    expect(markdownRenderedFootnoteLines(emptyListFirstLineFootnote)).toEqual([2]);

    const htmlBlockInFootnote =
      "Intro[^a]\n\n[^a]: <div>[^c]</div>\n\n    then[^b] and [^c]\n\n[^b]: same\n\n[^c]: same";
    expect(markdownRenderedFootnoteLines(htmlBlockInFootnote)).toEqual([2, 6, 8]);

    const mathInFootnote =
      "Intro[^a]\n\n[^a]: $x[^c]$\n\n    then[^b] and [^c]\n\n[^b]: same\n\n[^c]: same";
    expect(markdownRenderedFootnoteLines(mathInFootnote, true)).toEqual([2, 6, 8]);

    const nested = "Intro[^a]\n\n[^a]: foo[^b]\n\n[^b]: other";
    expect(markdownRenderedFootnoteLines(nested)).toEqual([2, 4]);
    expect(visibleFootnoteSource(nested, 2)).toBe("foo[^b]");
    expect(visibleFootnoteSource(nested, 4)).toBe("other");

    const cyclic = "Intro[^a]\n\n[^a]: foo[^b]\n\n[^b]: bar[^a]";
    expect(markdownRenderedFootnoteLines(cyclic)).toEqual([2, 4]);
  });
});
