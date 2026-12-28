import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

function mountSelectionViewport(content: HTMLElement) {
  const viewport = document.createElement("div");
  viewport.setAttribute("data-assistant-citation-viewport", "");
  viewport.style.cssText = "position:fixed;left:20px;top:20px;width:420px;height:120px;";
  viewport.append(content);
  document.body.append(viewport);
  return viewport;
}

async function selectNode(node: Node) {
  await act(async () => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

it("focuses the Cite button when Tab is pressed after selecting response text", async () => {
  const source = document.createElement("p");
  source.dataset.assistantCitationSource = "message-1";
  source.dataset.assistantCitationEnvironment = "environment";
  source.dataset.assistantCitationThread = "thread";
  source.textContent = "A selected response";
  const viewport = mountSelectionViewport(source);

  try {
    await using _screen = await render(
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={{
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread"),
        }}
        onCite={() => true}
      />,
    );

    await selectNode(source);

    const cite = page.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open in browser" }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{Tab}");

    await expect.element(cite).toHaveFocus();
  } finally {
    window.getSelection()?.removeAllRanges();
    viewport.remove();
  }
});

it.each([
  {
    name: "inline-code URL inside an assistant reply",
    build: () => {
      const source = document.createElement("p");
      source.dataset.assistantCitationSource = "message-1";
      source.dataset.assistantCitationEnvironment = "environment";
      source.dataset.assistantCitationThread = "thread";
      const code = document.createElement("code");
      code.textContent = "http://127.0.0.1:7603/pair#token=RGTPL8VJ334B";
      source.append("Open ", code);
      return { root: source, target: code };
    },
    expectedUrl: "http://127.0.0.1:7603/pair#token=RGTPL8VJ334B",
    expectCite: true,
  },
  {
    name: "labelled anchor link inside an assistant reply",
    build: () => {
      const source = document.createElement("p");
      source.dataset.assistantCitationSource = "message-1";
      source.dataset.assistantCitationEnvironment = "environment";
      source.dataset.assistantCitationThread = "thread";
      const anchor = document.createElement("a");
      anchor.href = "https://example.com/docs";
      anchor.textContent = "Read docs";
      source.append("See ", anchor);
      return { root: source, target: anchor };
    },
    expectedUrl: "https://example.com/docs",
    expectCite: true,
  },
  {
    name: "URL outside an assistant citation source",
    build: () => {
      const userBubble = document.createElement("p");
      userBubble.textContent = "https://example.com/user-link";
      return { root: userBubble, target: userBubble };
    },
    expectedUrl: "https://example.com/user-link",
    expectCite: false,
  },
])("offers Open in browser when selecting a $name", async ({ build, expectedUrl, expectCite }) => {
  const { root, target } = build();
  const viewport = mountSelectionViewport(root);
  const onOpenLink = vi.fn();

  try {
    await using _screen = await render(
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={{
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread"),
        }}
        onCite={() => true}
        onOpenLink={onOpenLink}
      />,
    );

    await selectNode(target);
    const openButton = page.getByRole("button", { name: "Open in browser" });
    await expect.element(openButton).toBeVisible();
    const citeButton = page.getByRole("button", { name: "Cite selection in composer" });
    if (expectCite) await expect.element(citeButton).toBeVisible();
    else await expect.element(citeButton).not.toBeInTheDocument();

    await openButton.click();
    expect(onOpenLink).toHaveBeenCalledWith(
      expectedUrl,
      expect.objectContaining({ metaKey: false, ctrlKey: false }),
    );
    await expect.element(openButton).not.toBeInTheDocument();
  } finally {
    window.getSelection()?.removeAllRanges();
    viewport.remove();
  }
});
