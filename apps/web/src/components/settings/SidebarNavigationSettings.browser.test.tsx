import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("toggles entries from the menu, omits Bot, and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", {
      name: "Navigation entries: Pull requests, Issues, Workflows, Usage",
    });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Bot" }))
      .not.toBeInTheDocument();
    const workflowsItem = page.getByRole("menuitemcheckbox", { name: "Workflows" });
    await expect.element(workflowsItem).toHaveAttribute("aria-checked", "true");
    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Requirements & deliveries" });
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");
    await userEvent.click(issuesItem);
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(
        screen.getByRole("button", { name: "Navigation entries: Pull requests, Workflows, Usage" }),
      )
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(
        screen.getByRole("button", {
          name: "Navigation entries: Pull requests, Issues, Workflows, Usage",
        }),
      )
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });

  it("ignores legacy hidden bot entries stored in localStorage", async () => {
    using _cleanup = withCleanHiddenEntries();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(["bot"]));
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    await expect
      .element(
        screen.getByRole("button", {
          name: "Navigation entries: Pull requests, Issues, Workflows, Usage",
        }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Show all navigation entries" }))
      .not.toBeInTheDocument();
  });
});
