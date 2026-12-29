import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { MarkdownImageRequest, NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

vi.mock("../lib/useUiTranslation", async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

type TaskListPressHandler = (event: {
  readonly index: number;
  readonly checked: boolean;
  readonly text: string;
}) => void;

const harness = vi.hoisted(() => ({
  segments: [] as Array<{
    readonly markdown: string;
    readonly containerStyle: Record<string, unknown> | undefined;
    readonly onTaskListItemPress: TaskListPressHandler | undefined;
    readonly onLayout:
      | ((event: {
          readonly nativeEvent: {
            readonly layout: { readonly width: number; readonly height: number };
          };
        }) => void)
      | undefined;
    readonly highlights:
      | ReadonlyArray<{
          readonly start: number;
          readonly end: number;
          readonly color: string;
          readonly borderRadius?: number;
        }>
      | undefined;
    readonly onRenderedTextChange:
      | ((event: {
          readonly text: string;
          readonly blocks: ReadonlyArray<{
            readonly start: number;
            readonly end: number;
            readonly kind: "text" | "code" | "table";
          }>;
        }) => void)
      | undefined;
    readonly onHighlightLayout:
      | ((event: {
          readonly highlights: ReadonlyArray<{
            readonly index: number;
            readonly x: number;
            readonly y: number;
            readonly width: number;
            readonly height: number;
          }>;
        }) => void)
      | undefined;
  }>,
}));

vi.mock("react-native-enriched-markdown", () => ({
  EnrichedMarkdownText: (props: {
    readonly markdown: string;
    readonly containerStyle?: Record<string, unknown>;
    readonly onTaskListItemPress?: TaskListPressHandler;
    readonly onLayout?: (event: {
      readonly nativeEvent: {
        readonly layout: { readonly width: number; readonly height: number };
      };
    }) => void;
    readonly highlights?: ReadonlyArray<{
      readonly start: number;
      readonly end: number;
      readonly color: string;
      readonly borderRadius?: number;
    }>;
    readonly onRenderedTextChange?: (event: {
      readonly text: string;
      readonly blocks: ReadonlyArray<{
        readonly start: number;
        readonly end: number;
        readonly kind: "text" | "code" | "table";
      }>;
    }) => void;
    readonly onHighlightLayout?: (event: {
      readonly highlights: ReadonlyArray<{
        readonly index: number;
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      }>;
    }) => void;
  }) => {
    harness.segments.push({
      markdown: props.markdown,
      containerStyle: props.containerStyle,
      onTaskListItemPress: props.onTaskListItemPress,
      onLayout: props.onLayout,
      highlights: props.highlights,
      onRenderedTextChange: props.onRenderedTextChange,
      onHighlightLayout: props.onHighlightLayout,
    });
    return <div data-enriched="" data-markdown={props.markdown} />;
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly onPress?: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  Share: { share: vi.fn() },
  StyleSheet: { hairlineWidth: 1 },
  Text: ({
    children,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
  }) => <span onClick={onPress}>{children}</span>,
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
  View: ({
    children,
    style,
    testID,
  }: {
    readonly children?: ReactNode;
    readonly style?: unknown;
    readonly testID?: string;
  }) => (
    <div data-testid={testID} data-style={style === undefined ? "" : JSON.stringify(style)}>
      {children}
    </div>
  ),
}));

vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light", mathRenderingEnabled: false }),
}));
vi.mock("./useEnrichedLinkVariants", () => ({
  useEnrichedLinkVariants: () => ({ linkVariants: undefined, linkPillContent: undefined }),
}));
vi.mock("./codeBlockMarkdown", () => ({
  codeFenceRenderer: (fence: string, mathRenderingEnabled: boolean) => {
    if (fence === "mermaid") return { kind: "mermaid" };
    if (fence === "math" && mathRenderingEnabled) return { kind: "math" };
    if (fence === "sql") return { kind: "highlight", language: "sql" };
    return { kind: "native" };
  },
}));
vi.mock("./HighlightedCodeBlock", () => ({ HighlightedCodeBlock: () => null }));
vi.mock("./MermaidCodeBlock", () => ({ MermaidCodeBlock: () => null }));
vi.mock("../components/ui/Menu", () => ({
  Menu: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../lib/composerContextClipboard", () => ({
  attachComposerContextClipboard: vi.fn(),
}));
vi.mock("./selectionCopyComposerContext", () => ({
  writeCopiedSelectionComposerContext: vi.fn(),
}));

import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import {
  canTrimAndroidTrailingSpace,
  INITIAL_ANDROID_HEIGHT_FLOOR,
  MobileEnrichedMarkdownText,
  parseMarkdownTable,
  reduceAndroidHeightFloor,
  resolveAndroidTailHighlightRange,
  serializeMarkdownTableToCsv,
  splitMarkdownTables,
} from "./EnrichedMarkdownText";

const textStyle: NativeMarkdownTextStyle = {
  color: "#000",
  strongColor: "#000",
  mutedColor: "#666",
  linkColor: "#00f",
  inlineCodeColor: "#333",
  codeColor: "#333",
  codeBackgroundColor: "#eee",
  codeBlockBackgroundColor: "#eee",
  fileTextColor: "#333",
  quoteMarkerColor: "#ccc",
  dividerColor: "#ddd",
  fontSize: 16,
  lineHeight: 22,
  fontFamily: "System",
  headingFontFamily: "System",
  boldFontFamily: "System",
  monoFontFamily: "Mono",
};

const imageElement = (image: MarkdownImageRequest) => <div data-image={image.href} />;

const stackedScreenshots = [
  "部署完成，截图如下：",
  "",
  "![运行结果](shot-1.png)",
  "![运行结果](shot-2.png)",
  "![运行结果](shot-3.png)",
  "",
  "> 已在小米 HyperOS 上验收。",
].join("\n");

const documentOrder = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("[data-enriched],[data-image]")].map((element) =>
    element.hasAttribute("data-image") ? "image" : "markdown",
  );

const imageMargins = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("div[data-style]")]
    .map((element) => JSON.parse(element.dataset.style ?? "null") as Record<string, unknown>)
    .filter((style) => style !== null && "marginTop" in style)
    .map(({ marginTop, marginBottom }) => ({ marginTop, marginBottom }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.segments.length = 0;
});

it("renders stacked images as React views between native segments, in document order", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={stackedScreenshots}
          textStyle={textStyle}
          renderImage={imageElement}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["markdown", "image", "image", "image", "markdown"]);
    expect(harness.segments).toHaveLength(2);
    expect(imageMargins(container)).toEqual([
      { marginTop: 8, marginBottom: 16 },
      { marginTop: 0, marginBottom: 16 },
      { marginTop: 0, marginBottom: 16 },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders a single standalone image with no native segment and no trailing margin", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown="![cap](shot.png)"
          textStyle={textStyle}
          renderImage={imageElement}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["image"]);
    expect(harness.segments).toHaveLength(0);
    expect(imageMargins(container)).toEqual([{ marginTop: 0, marginBottom: 0 }]);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["null", () => null],
  ["undefined", () => undefined],
])("collapses to one native segment when the renderer returns %s", async (_name, renderImage) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={stackedScreenshots}
          textStyle={textStyle}
          renderImage={renderImage}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["markdown"]);
    expect(harness.segments).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("rewrites a user message's leading /skill into a synthetic markdown link", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown="/Ponytail-Review check"
          userMessage
          skills={[{ name: "ponytail-review", displayName: "Ponytail Review" }]}
          textStyle={textStyle}
        />,
      ),
    );
    expect(harness.segments.at(-1)?.markdown).toBe(
      "[/Ponytail-Review](t3-slash-skill://v1/%2FPonytail-Review) check",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps /skill literal when the message is not a user message or not at the opening", async () => {
  for (const [markdown, userMessage] of [
    ["/Ponytail-Review check", false],
    ["hello\n\n/Ponytail-Review", true],
  ] as const) {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={markdown}
            userMessage={userMessage}
            skills={[{ name: "ponytail-review", displayName: "Ponytail Review" }]}
            textStyle={textStyle}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.markdown).toBe(markdown);
    } finally {
      await act(async () => root.unmount());
    }
  }
});

it("offsets a task list after a standalone image by the document-wide index", async () => {
  const onTaskListItemPress = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const tasks = [
    "- [ ] 第一步",
    "",
    "- [x] 第二步",
    "",
    "![截图](shot.png)",
    "",
    "- [ ] 第三步",
  ].join("\n");
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={tasks}
          textStyle={textStyle}
          renderImage={imageElement}
          onTaskListItemPress={onTaskListItemPress}
        />,
      ),
    );
    const afterImage = harness.segments.find((segment) => segment.markdown.includes("第三步"));
    expect(afterImage).toBeDefined();
    act(() => afterImage!.onTaskListItemPress!({ index: 0, checked: true, text: "第三步" }));
    expect(onTaskListItemPress).toHaveBeenCalledWith({
      index: 2,
      checked: true,
      text: "第三步",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("selects the last non-empty paragraph or trailing block for Android height probing", () => {
  const prose = "第一段\n\n验证结果：全绿。\n\n";
  expect(
    resolveAndroidTailHighlightRange(prose, [{ start: 0, end: prose.length, kind: "text" }]),
  ).toEqual({
    start: prose.indexOf("验证结果"),
    end: prose.indexOf("全绿。") + "全绿。".length,
  });

  const withCode = "说明\nconst x = 1;";
  expect(
    resolveAndroidTailHighlightRange(withCode, [
      { start: 0, end: 2, kind: "text" },
      { start: 3, end: withCode.length, kind: "code" },
    ]),
  ).toEqual({ start: 3, end: withCode.length });

  expect(
    resolveAndroidTailHighlightRange("\n  \n", [{ start: 0, end: 4, kind: "text" }]),
  ).toBeNull();
});

it("guards Android trailing-space trimming against unprobed trailing blocks", () => {
  expect(canTrimAndroidTrailingSpace("第一段\n\n并走双审与回归门禁。", false)).toBe(true);
  expect(canTrimAndroidTrailingSpace("说明\n\n```ts\nconst x = 1;\n```", false)).toBe(true);
  expect(canTrimAndroidTrailingSpace("```mermaid\ngraph TD\n```\n\n结尾正文", true)).toBe(true);
  expect(canTrimAndroidTrailingSpace("> 引用内容", false)).toBe(true);
  expect(canTrimAndroidTrailingSpace("正文\n\n---\n\n最后一段", false)).toBe(true);

  expect(canTrimAndroidTrailingSpace("正文\n\n---", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("正文\n\n---\n\n[ref]: https://example.com", false)).toBe(
    false,
  );
  expect(canTrimAndroidTrailingSpace("正文\n\n$$x^2 + y^2$$", true)).toBe(false);
  expect(canTrimAndroidTrailingSpace("正文\n\n$$x^2 + y^2$$", false)).toBe(true);
  expect(canTrimAndroidTrailingSpace("正文\n\n```mermaid\ngraph TD\n```", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("正文\n\n```math\nx^2\n```", true)).toBe(false);
  expect(canTrimAndroidTrailingSpace("正文\n\n```sql\nselect 1;\n```", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("正文\n\n```mermaid\ngraph TD", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("> ![图](a.png)", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("> ![第一行\n> 第二行](a.png)", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("- 第一项\n- ---", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("> ", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("> [!NOTE]", false)).toBe(false);
  expect(canTrimAndroidTrailingSpace("- [ ]", false)).toBe(false);
});

it("tracks Android overflow, over-measurement trim, resize, style change, and self-healing without latching stale bounds", () => {
  const portraitMarkdown = "第一段\n\n验证结果：全绿。";
  const portraitText = "第一段\n验证结果：全绿。";

  // Overflow: StaticLayout measured 240dp while AppCompatTextView reached 266dp.
  let state = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 240,
    markdown: portraitMarkdown,
  });
  state = reduceAndroidHeightFloor(state, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  expect(state.tailRange).toEqual({
    start: portraitText.indexOf("验证结果"),
    end: portraitText.length,
  });
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);
  expect(state.marginBottom).toBeUndefined();

  // Relayout at the raised height keeps the unclamped natural height and stays stable.
  state = reduceAndroidHeightFloor(state, {
    kind: "layout",
    width: 360,
    height: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);

  // If native reports the real bottom back at natural height (e.g. backup probe after slow render),
  // minHeight clears cleanly.
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 240,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBeUndefined();

  // Re-establish overflow, then widen viewport: stale portrait floor clears immediately so Yoga
  // re-measures landscape naturally instead of pinning height at 266dp.
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);
  state = reduceAndroidHeightFloor(state, {
    kind: "layout",
    width: 720,
    height: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBeUndefined();
  expect(state.marginBottom).toBeUndefined();
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: portraitMarkdown,
  });
  state = reduceAndroidHeightFloor(state, {
    kind: "layout",
    width: 720,
    height: 120,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBeUndefined();
  expect(state.marginBottom).toBeUndefined();

  // Over-measurement: StaticLayout measured 10500.4dp while AppCompatTextView ended at 9970dp.
  let overMeasured = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 10500.4,
    markdown: portraitMarkdown,
    canTrim: true,
  });
  overMeasured = reduceAndroidHeightFloor(overMeasured, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  overMeasured = reduceAndroidHeightFloor(overMeasured, {
    kind: "highlightLayout",
    renderedBottom: 9970,
    markdown: portraitMarkdown,
    canTrim: true,
  });
  expect(overMeasured.minHeight).toBeUndefined();
  expect(overMeasured.marginBottom).toBe(-530);

  // Dynamic native growth (e.g. code block wrap toggle) holds the trimmed wrapper steady until
  // the accompanying onHighlightLayout reports the new bottom, and also trims immediately if Yoga
  // grew without moving the drawn bottom (where native deduplicates onHighlightLayout).
  overMeasured = reduceAndroidHeightFloor(overMeasured, {
    kind: "layout",
    width: 360,
    height: 10700.4,
    markdown: portraitMarkdown,
    canTrim: true,
  });
  expect(overMeasured.marginBottom).toBe(-730);
  overMeasured = reduceAndroidHeightFloor(overMeasured, {
    kind: "highlightLayout",
    renderedBottom: 10170,
    markdown: portraitMarkdown,
    canTrim: true,
  });
  expect(overMeasured.marginBottom).toBe(-530);

  // Rotating landscape (with active minHeight) back to taller portrait keeps portrait's
  // unclamped naturalHeight so subsequent highlightLayout still detects portrait overflow.
  let landscapeToPortrait = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 720,
    height: 120,
    markdown: portraitMarkdown,
  });
  landscapeToPortrait = reduceAndroidHeightFloor(landscapeToPortrait, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  landscapeToPortrait = reduceAndroidHeightFloor(landscapeToPortrait, {
    kind: "highlightLayout",
    renderedBottom: 135,
    markdown: portraitMarkdown,
  });
  expect(landscapeToPortrait.minHeight).toBe(135);
  landscapeToPortrait = reduceAndroidHeightFloor(landscapeToPortrait, {
    kind: "layout",
    width: 360,
    height: 240,
    markdown: portraitMarkdown,
  });
  expect(landscapeToPortrait.minHeight).toBeUndefined();
  expect(landscapeToPortrait.naturalHeight).toBe(240);
  landscapeToPortrait = reduceAndroidHeightFloor(landscapeToPortrait, {
    kind: "highlightLayout",
    renderedBottom: 266,
    markdown: portraitMarkdown,
  });
  expect(landscapeToPortrait.minHeight).toBe(266);

  // Native organic shrink (e.g. code block unwrap 500 -> 400) clears stale renderedBottom instead
  // of bouncing minHeight back to 500 for a frame.
  let unwrapped = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 500,
    markdown: portraitMarkdown,
  });
  unwrapped = reduceAndroidHeightFloor(unwrapped, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  unwrapped = reduceAndroidHeightFloor(unwrapped, {
    kind: "highlightLayout",
    renderedBottom: 500,
    markdown: portraitMarkdown,
  });
  unwrapped = reduceAndroidHeightFloor(unwrapped, {
    kind: "layout",
    width: 360,
    height: 400,
    markdown: portraitMarkdown,
  });
  expect(unwrapped.minHeight).toBeUndefined();
  expect(unwrapped.marginBottom).toBeUndefined();

  // Empty trailing native code block (block.end === block.start) must not trim to the earlier block.
  let emptyCodeTail = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 120,
    markdown: "说明\n\n```ts\n```",
    canTrim: true,
  });
  emptyCodeTail = reduceAndroidHeightFloor(emptyCodeTail, {
    kind: "renderedText",
    text: "说明\n",
    blocks: [
      { start: 0, end: 2, kind: "text" },
      { start: 3, end: 3, kind: "code" },
    ],
    markdown: "说明\n\n```ts\n```",
  });
  emptyCodeTail = reduceAndroidHeightFloor(emptyCodeTail, {
    kind: "highlightLayout",
    renderedBottom: 30,
    markdown: "说明\n\n```ts\n```",
    canTrim: true,
  });
  expect(emptyCodeTail.marginBottom).toBeUndefined();

  // Unprobed trailing blocks (canTrim: false) never apply negative marginBottom.
  const unprobed = reduceAndroidHeightFloor(overMeasured, {
    kind: "highlightLayout",
    renderedBottom: 9800,
    markdown: portraitMarkdown,
    canTrim: false,
  });
  expect(unprobed.marginBottom).toBeUndefined();

  // Style/link layout key change invalidates previous renderedBottom so shrinking never latches.
  let styleShrank = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 9968,
    markdown: portraitMarkdown,
    layoutKey: "style-0",
  });
  styleShrank = reduceAndroidHeightFloor(styleShrank, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  styleShrank = reduceAndroidHeightFloor(styleShrank, {
    kind: "highlightLayout",
    renderedBottom: 9968,
    markdown: portraitMarkdown,
    layoutKey: "style-0",
  });
  styleShrank = reduceAndroidHeightFloor(styleShrank, {
    kind: "layout",
    width: 360,
    height: 9923.8,
    markdown: portraitMarkdown,
    layoutKey: "style-1",
  });
  expect(styleShrank.minHeight).toBeUndefined();
  expect(styleShrank.marginBottom).toBeUndefined();

  // Empty rendered text clears all adjustments.
  state = reduceAndroidHeightFloor(overMeasured, {
    kind: "renderedText",
    text: "",
    blocks: [],
    markdown: "",
  });
  expect(state.minHeight).toBeUndefined();
  expect(state.marginBottom).toBeUndefined();

  // Shorter markdown's onLayout arrives before onRenderedTextChange: stale bounds never latch.
  let clean = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 720,
    height: 120,
    markdown: portraitMarkdown,
  });
  clean = reduceAndroidHeightFloor(clean, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  clean = reduceAndroidHeightFloor(clean, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: portraitMarkdown,
  });
  clean = reduceAndroidHeightFloor(clean, {
    kind: "layout",
    width: 720,
    height: 40,
    markdown: "简短",
  });
  expect(clean.minHeight).toBeUndefined();
  expect(clean.marginBottom).toBeUndefined();
  clean = reduceAndroidHeightFloor(clean, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: "简短",
  });
  expect(clean.minHeight).toBeUndefined();
  expect(clean.marginBottom).toBeUndefined();
});

it("defers Android height probing while streaming, trims over-measurement, resets across style changes, and stays inert on iOS", async () => {
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"第一段\n\n验证结果：全绿。"}
          streaming
          textStyle={textStyle}
        />,
      ),
    );
    const streamingSegment = harness.segments.at(-1)!;
    if (!isAndroid) {
      expect(streamingSegment.onRenderedTextChange).toBeUndefined();
      expect(streamingSegment.onHighlightLayout).toBeUndefined();
      expect(streamingSegment.highlights).toBeUndefined();
      expect(streamingSegment.onLayout).toBeUndefined();
      return;
    }

    // While streaming, keep onLayout warm but do not enable bridge-heavy text/highlight probing.
    expect(streamingSegment.onLayout).toBeTypeOf("function");
    expect(streamingSegment.onRenderedTextChange).toBeUndefined();
    expect(streamingSegment.onHighlightLayout).toBeUndefined();
    expect(streamingSegment.highlights).toBeUndefined();

    await act(async () => {
      streamingSegment.onLayout?.({ nativeEvent: { layout: { width: 360, height: 240 } } });
    });

    // Once streaming stops, native emits onRenderedTextChange for the final markdown and height
    // probing uses the layout height already captured during streaming.
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"第一段\n\n验证结果：全绿。"}
          streaming={false}
          textStyle={textStyle}
        />,
      ),
    );
    const settled = harness.segments.at(-1)!;
    expect(settled.onRenderedTextChange).toBeTypeOf("function");

    const renderedText = "第一段\n验证结果：全绿。";
    await act(async () => {
      settled.onRenderedTextChange?.({
        text: renderedText,
        blocks: [{ start: 0, end: renderedText.length, kind: "text" }],
      });
    });

    const probed = harness.segments.at(-1)!;
    expect(probed.highlights).toEqual([
      {
        start: renderedText.indexOf("验证结果"),
        end: renderedText.length,
        color: "transparent",
        borderRadius: 0,
        padding: 0,
      },
    ]);

    // Overflow raises minHeight.
    await act(async () => {
      probed.onHighlightLayout?.({
        highlights: [{ index: 0, x: 0, y: 242, width: 300, height: 23.4 }],
      });
    });
    expect(harness.segments.at(-1)?.containerStyle?.minHeight).toBe(266);
    expect(harness.segments.at(-1)?.containerStyle?.marginBottom).toBeUndefined();

    // Over-measurement trims with negative marginBottom and clips the wrapper View.
    await act(async () => {
      harness.segments.at(-1)?.onHighlightLayout?.({
        highlights: [{ index: 0, x: 0, y: 150, width: 300, height: 20 }],
      });
    });
    expect(harness.segments.at(-1)?.containerStyle?.minHeight).toBeUndefined();
    expect(harness.segments.at(-1)?.containerStyle?.marginBottom).toBe(-70);
    const clipWrapper = container.querySelector("[data-enriched]")?.parentElement;
    expect(JSON.parse(clipWrapper?.dataset.style ?? "null")).toEqual({
      flexShrink: 1,
      minWidth: 0,
      overflow: "hidden",
    });

    // Pure color changes (theme toggle) do not disturb highlights or trigger style re-probing.
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"第一段\n\n验证结果：全绿。"}
          streaming={false}
          textStyle={{ ...textStyle, color: "#fff" }}
        />,
      ),
    );
    expect(harness.segments.at(-1)?.highlights).toBeDefined();
    expect(harness.segments.at(-1)?.containerStyle?.marginBottom).toBe(-70);

    // Layout-affecting style change (fontSize shrink) immediately clears stale adjustment and
    // pauses highlights until native's async render executor settles, then runs primary + backup probes.
    vi.useFakeTimers();
    try {
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={"第一段\n\n验证结果：全绿。"}
            streaming={false}
            textStyle={{ ...textStyle, fontSize: 14, lineHeight: 20 }}
          />,
        ),
      );
      const midStyleChange = harness.segments.at(-1)!;
      expect(midStyleChange.containerStyle?.marginBottom).toBeUndefined();
      expect(midStyleChange.containerStyle?.minHeight).toBeUndefined();
      expect(midStyleChange.highlights).toBeUndefined();

      // Synchronous layout + stale highlight clear echo while paused must not latch.
      await act(async () => {
        midStyleChange.onLayout?.({ nativeEvent: { layout: { width: 360, height: 210 } } });
        midStyleChange.onHighlightLayout?.({
          highlights: [{ index: 0, x: 0, y: 242, width: 300, height: 23.4 }],
        });
      });
      expect(harness.segments.at(-1)?.containerStyle?.minHeight).toBeUndefined();

      // Primary probe after 80ms re-enables highlights (pass 0); backup probe at 300ms nudges pass 1
      // when highlightLayout hasn't settled cleanly yet.
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(harness.segments.at(-1)?.highlights?.[0]?.borderRadius).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(220);
      });
      expect(harness.segments.at(-1)?.highlights?.[0]?.borderRadius).toBe(1);

      // Rapid A -> B -> A style round-trip within 80ms still pauses highlights instead of colliding
      // with the old key; once 80ms probe matches naturalHeight cleanly, 300ms backup probe is skipped.
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={"第一段\n\n验证结果：全绿。"}
            streaming={false}
            textStyle={{ ...textStyle, fontSize: 18, lineHeight: 24 }}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.highlights).toBeUndefined();

      await act(async () => {
        vi.advanceTimersByTime(40);
      });
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={"第一段\n\n验证结果：全绿。"}
            streaming={false}
            textStyle={{ ...textStyle, fontSize: 14, lineHeight: 20 }}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.highlights).toBeUndefined();
      await act(async () => {
        harness.segments
          .at(-1)
          ?.onLayout?.({ nativeEvent: { layout: { width: 360, height: 210 } } });
      });

      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      const afterRoundTrip = harness.segments.at(-1)!;
      expect(afterRoundTrip.highlights?.[0]?.borderRadius).toBe(0);
      await act(async () => {
        afterRoundTrip.onHighlightLayout?.({
          highlights: [{ index: 0, x: 0, y: 190, width: 300, height: 20 }],
        });
      });

      const rendersBeforeBackup = harness.segments.length;
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(harness.segments.length).toBe(rendersBeforeBackup);
      expect(harness.segments.at(-1)?.highlights?.[0]?.borderRadius).toBe(0);

      // Post-mount markdown edit with unchanged plain renderedText (e.g. task checkbox toggle)
      // cycles onRenderedTextChange so native re-emits and keeps height probing active.
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={"- [ ] 第一项"}
            streaming={false}
            textStyle={textStyle}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.onRenderedTextChange).toBeUndefined();
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      expect(harness.segments.at(-1)?.onRenderedTextChange).toBeTypeOf("function");
      await act(async () => {
        harness.segments
          .at(-1)
          ?.onLayout?.({ nativeEvent: { layout: { width: 360, height: 100 } } });
        harness.segments.at(-1)?.onRenderedTextChange?.({
          text: "第一项",
          blocks: [{ start: 0, end: 3, kind: "text" }],
        });
      });

      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={"- [x] 第一项"}
            streaming={false}
            textStyle={textStyle}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.onRenderedTextChange).toBeUndefined();
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      const afterCheckbox = harness.segments.at(-1)!;
      expect(afterCheckbox.onRenderedTextChange).toBeTypeOf("function");
      await act(async () => {
        afterCheckbox.onLayout?.({ nativeEvent: { layout: { width: 360, height: 100 } } });
        afterCheckbox.onRenderedTextChange?.({
          text: "第一项",
          blocks: [{ start: 0, end: 3, kind: "text" }],
        });
      });
      await act(async () => {
        harness.segments.at(-1)?.onHighlightLayout?.({
          highlights: [{ index: 0, x: 0, y: 0, width: 100, height: 40 }],
        });
      });
      expect(harness.segments.at(-1)?.containerStyle?.marginBottom).toBe(-60);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not trim Android trailing space when markdown ends with an unprobed block", async () => {
  if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") return;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"结尾说明\n\n---"}
          streaming={false}
          textStyle={textStyle}
        />,
      ),
    );
    const segment = harness.segments.at(-1)!;
    await act(async () => {
      segment.onLayout?.({ nativeEvent: { layout: { width: 360, height: 120 } } });
      segment.onRenderedTextChange?.({
        text: "结尾说明\n \n",
        blocks: [{ start: 0, end: 7, kind: "text" }],
      });
    });
    await act(async () => {
      harness.segments.at(-1)?.onHighlightLayout?.({
        highlights: [{ index: 0, x: 0, y: 0, width: 100, height: 22 }],
      });
    });
    expect(harness.segments.at(-1)?.containerStyle?.marginBottom).toBeUndefined();
    expect(harness.segments.at(-1)?.containerStyle?.minHeight).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("parses standalone GFM tables outside fenced code blocks and serializes them to RFC 4180 CSV", () => {
  const sample = [
    "- [ ] First task",
    "",
    "| Tool | Notes | Score |",
    "| :--- | :---: | ---: |",
    '| `alpha` | **fast**, "clean" | 98 |',
    "| a \\| b | [docs](<https://example.com>)<br>line2 | 95 |",
    "",
    "```markdown",
    "| Ignored | Table |",
    "| --- | --- |",
    "| inside | fence |",
    "```",
    "",
    "Title",
    "---",
    "",
    "- [ ] Second task",
  ].join("\n");

  const segments = splitMarkdownTables(sample);
  expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "table", "markdown"]);
  const tableSegment = segments[1]!;
  expect(tableSegment.kind).toBe("table");
  if (tableSegment.kind !== "table") return;
  expect(tableSegment.table.headers).toEqual(["Tool", "Notes", "Score"]);
  expect(tableSegment.table.alignments).toEqual(["left", "center", "right"]);
  expect(tableSegment.table.rows).toEqual([
    ["`alpha`", '**fast**, "clean"', "98"],
    ["a | b", "[docs](<https://example.com>)<br>line2", "95"],
  ]);

  const trailing = segments[2]!;
  expect(trailing.kind).toBe("markdown");
  if (trailing.kind === "markdown") {
    expect(trailing.taskIndexOffset).toBe(1);
    expect(trailing.markdown).toContain("| Ignored | Table |");
    expect(trailing.markdown).toContain("Title\n---");
  }

  expect(serializeMarkdownTableToCsv(tableSegment.table)).toBe(
    ["Tool,Notes,Score", 'alpha,"fast, ""clean""",98', "a | b,docs line2,95"].join("\n"),
  );
  expect(parseMarkdownTable("Title\n---")).toBeNull();
});

it("renders Markdown tables as full-width cards with Copy and delegates custom table rendering", async () => {
  vi.mocked(copyTextWithHaptic).mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const tableMarkdown = [
    "Intro paragraph.",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    "| Latency | `12ms` |",
    "| Status | OK, ready |",
    "",
    "Closing note.",
  ].join("\n");
  try {
    await act(async () =>
      root.render(<MobileEnrichedMarkdownText markdown={tableMarkdown} textStyle={textStyle} />),
    );

    expect(harness.segments).toHaveLength(2);
    const card = container.querySelector('[data-testid="markdown-table-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Table · 2×2");
    expect(card?.textContent).toContain("Latency");
    expect(card?.textContent).toContain("12ms");

    const copyButton = card?.querySelector<HTMLButtonElement>('button[aria-label="Copy"]');
    expect(copyButton).not.toBeNull();
    await act(async () => copyButton!.click());
    expect(copyTextWithHaptic).toHaveBeenCalledWith(
      [
        "| Metric | Value |",
        "| --- | ---: |",
        "| Latency | `12ms` |",
        "| Status | OK, ready |",
      ].join("\n"),
      { target: "markdown table" },
    );

    const renderedTables: string[] = [];
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={tableMarkdown}
          textStyle={textStyle}
          renderTable={(table) => {
            renderedTables.push(serializeMarkdownTableToCsv(table));
            return <div data-testid="custom-table" />;
          }}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="custom-table"]')).not.toBeNull();
    expect(renderedTables).toEqual(['Metric,Value\nLatency,12ms\nStatus,"OK, ready"']);
  } finally {
    await act(async () => root.unmount());
  }
});
