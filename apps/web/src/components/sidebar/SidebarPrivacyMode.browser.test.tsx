import "~/index.css";
import { expect, it, vi } from "vite-plus/test";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isPrivacyModeEnabled, setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ProjectLabel } from "../ProjectLabel";
import { SidebarNavigationRail } from "./SidebarChrome";
import { computeVisibleSidebarShortcutCount, SIDEBAR_PREFERENCES_KEY } from "./sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => [],
  usePullRequestsSupported: () => true,
}));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarThreadUndoNotice", () => ({ SidebarThreadUndoNotice: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () => null,
}));

async function renderRail() {
  return render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="flex h-96">
          <SidebarNavigationRail />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
}

function cleanup() {
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);
  setPrivacyModeEnabled(false);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
}

it("renders the unified left rail shortcuts with Bot in the upper rail and Usage in the lower rail above Settings", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await renderRail();
  for (const name of [
    "Threads",
    "Bot",
    "Pull requests",
    "Requirements & deliveries",
    "Skills",
    "Usage",
    "Settings",
  ]) {
    await expect.element(screen.getByRole("button", { name })).toBeVisible();
  }
  const railShortcuts = [...screen.container.querySelectorAll<HTMLElement>("[data-shortcut]")].map(
    (element) => element.getAttribute("data-shortcut"),
  );
  expect(railShortcuts).toEqual([
    "threads",
    "bot",
    "pullRequests",
    "requirements",
    "skills",
    "usage",
    "settings",
  ]);
  expect(screen.container.querySelector('button[aria-label="Archived"]')).toBeNull();
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();

  // Turning privacy mode on mounts the active exit icon and exiting keeps focus in the rail.
  await act(() => setPrivacyModeEnabled(true));
  const exitButton = screen.getByRole("button", { name: "Turn off privacy mode" });
  await expect.element(exitButton).toBeVisible();
  await expect.element(exitButton).toHaveAttribute("aria-pressed", "true");
  expect(document.documentElement.dataset.privacyMode).toBe("on");

  await exitButton.click();
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
  await expect.element(screen.getByRole("button", { name: "Settings" })).toHaveFocus();
});

it("computes sidebar shortcut overflow accurately at default and scaled interface font sizes", () => {
  expect(computeVisibleSidebarShortcutCount({ totalCount: 5, availableWidth: 176 })).toBe(5);
  expect(computeVisibleSidebarShortcutCount({ totalCount: 5, availableWidth: 175 })).toBe(3);
  expect(computeVisibleSidebarShortcutCount({ totalCount: 5, availableWidth: 60 })).toBe(0);
  expect(computeVisibleSidebarShortcutCount({ totalCount: 5, availableWidth: 0 })).toBe(0);
  // At 20px root font size (40px slots, 5px gaps), 5 icons need 220px and must overflow at 204px.
  expect(
    computeVisibleSidebarShortcutCount({
      totalCount: 5,
      availableWidth: 204,
      slotWidth: 40,
      gap: 5,
    }),
  ).toBe(3);
});

it("localizes the accessible exit label when privacy mode is active", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  await using screen = await renderRail();

  await act(() => setPrivacyModeEnabled(true));
  await expect.element(screen.getByRole("button", { name: "关闭隐私模式" })).toBeVisible();
  await screen.getByRole("button", { name: "关闭隐私模式" }).click();
  expect(screen.container.querySelector('button[aria-label="关闭隐私模式"]')).toBeNull();
});

it("tags the three masked regions, avoids nested double-blur, and leaves them mounted across toggles", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await render(
    <div>
      <ProjectLabel name="SENTINEL PROJECT" project={{ isScratch: false }} />
      <span data-privacy="title">SENTINEL TITLE</span>
      <div data-privacy="message">
        SENTINEL MESSAGE
        <span data-privacy="title">NESTED TITLE</span>
        <img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
      </div>
    </div>,
  );

  // Real components render the real text and only tag it; CSS does the masking.
  const projectName = screen.container.querySelector<HTMLElement>('[data-privacy="project"]');
  const title = screen.container.querySelector<HTMLElement>('div > [data-privacy="title"]');
  const message = screen.container.querySelector<HTMLElement>('[data-privacy="message"]');
  const nestedTitle = message?.querySelector<HTMLElement>('[data-privacy="title"]');
  const nestedImage = message?.querySelector<HTMLElement>("img");
  expect(projectName).not.toBeNull();
  expect(projectName?.textContent).toContain("SENTINEL PROJECT");

  await act(() => setPrivacyModeEnabled(true));
  expect(isPrivacyModeEnabled()).toBe(true);
  expect(document.documentElement.dataset.privacyMode).toBe("on");
  // The markers stay in the DOM, so an on/off toggle never remounts or reflows the text.
  expect(getComputedStyle(projectName!).filter).toContain("blur(");
  expect(getComputedStyle(title!).filter).toContain("blur(");
  expect(getComputedStyle(message!).filter).toContain("blur(");
  // Nested markers inherit the outer blur without compounding a second filter.
  expect(getComputedStyle(nestedTitle!).filter).toBe("none");
  expect(getComputedStyle(nestedImage!).filter).toContain("blur(");

  await act(() => setPrivacyModeEnabled(false));
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
  expect(getComputedStyle(projectName!).filter).toBe("none");
  expect(getComputedStyle(message!).filter).toBe("none");
});
