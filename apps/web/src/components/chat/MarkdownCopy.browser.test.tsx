import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { render } from "../../../test/render";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { MarkdownTable } from "./MarkdownTable";

// Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
function withoutAsyncClipboard() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
  return {
    execCommand,
    [Symbol.dispose]() {
      execCommand.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
      if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
    },
  };
}

describe("markdown copy without the async clipboard", () => {
  it("copies a code block through the execCommand fallback", async () => {
    await using screen = await render(
      <MarkdownCodeBlock
        code="echo hi"
        language="sh"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>echo hi</code>
        </pre>
      </MarkdownCodeBlock>,
      // The block renders no links and reads no route.
      { router: false },
    );
    using clipboard = withoutAsyncClipboard();

    await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(clipboard.execCommand).toHaveBeenCalledWith("copy");
  });
});

function createWideCanvasContext(width: number) {
  const layout = resolveChatCanvasLayout({
    container: { width, height: 900 },
    preview: null,
    maxChatWidth: 736,
    composerHeight: 160,
  });
  return {
    container: { width, height: 900 },
    lane: { padding: 48, minChatWidth: 640 },
    layout,
    previewKey: null,
    measureDetailsCard: () => {},
    detailsCardTopInset: 0,
    preferredDetailsCard: null,
    detailsCardPlacement: null,
  };
}

function SampleWideTable() {
  return (
    <MarkdownTable>
      <thead>
        <tr>
          <th>#</th>
          <th>Endpoint</th>
          <th>Calls</th>
          <th>Caller</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>1</td>
          <td>POST /api/bankline/getBankLineQualityInfoV2</td>
          <td>14,970</td>
          <td>com.sankuai.cloud.sys.beidou</td>
        </tr>
        <tr>
          <td>2</td>
          <td>GET /api/payline/v1/lineMap</td>
          <td>9,543</td>
          <td>com.sankuai.cloud.sys.netflow</td>
        </tr>
      </tbody>
    </MarkdownTable>
  );
}

function withClientSettings(autoExpandTables: boolean) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, autoExpandTables });
  return {
    [Symbol.dispose]() {
      __resetClientSettingsPersistenceForTests();
    },
  };
}

describe("MarkdownTable expansion", () => {
  it("expands inline on wide chat canvases and honors auto-expand with per-table collapse override", async () => {
    using _settings = withClientSettings(false);
    const canvas = createWideCanvasContext(1600);
    await using screen = await render(
      <ChatCanvasContext value={canvas}>
        <div className="chat-markdown" data-wide-table-host="true">
          <SampleWideTable />
        </div>
      </ChatCanvasContext>,
      { router: false },
    );

    const container = screen.container.querySelector(".chat-markdown-table-container")!;
    expect(container.getAttribute("data-markdown-table-expanded")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Expand table" }));
    expect(container.getAttribute("data-markdown-table-expanded")).toBe("inline");

    await userEvent.click(screen.getByRole("button", { name: "Collapse table" }));
    expect(container.getAttribute("data-markdown-table-expanded")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Auto-expand wide tables" }));
    await expect
      .element(screen.getByRole("button", { name: "Disable auto-expand wide tables" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(container.getAttribute("data-markdown-table-expanded")).toBe("inline");

    // Collapsing a single table overrides auto-expand without turning off the setting.
    await userEvent.click(screen.getByRole("button", { name: "Collapse table" }));
    expect(container.getAttribute("data-markdown-table-expanded")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Disable auto-expand wide tables" }).element(),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("falls back to the full-view dialog when inline wide room is unavailable", async () => {
    using _settings = withClientSettings(false);
    await using screen = await render(
      <div className="chat-markdown">
        <SampleWideTable />
      </div>,
      { router: false },
    );

    expect(
      screen.container.querySelector('button[aria-label="Auto-expand wide tables"]'),
    ).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Expand table" }));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText("2 rows · 4 columns")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
