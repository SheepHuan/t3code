import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { closeBotAmbientSheet, useBotAmbientState } from "../components/bot/botAmbientStore";
import { useThemeEditorStore } from "../components/settings/themeEditorStore";
import { installCommandPaletteCommands } from "./commandPaletteCommands";

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+k", command: "commandPalette.toggle" },
  { key: "mod+alt+shift+t", command: "themeEditor.toggle" },
  { key: "mod+u", command: "usage.open" },
  { key: "mod+.", command: "bot.panel.toggle", when: "!terminalFocus" },
  { key: "mod+shift+.", command: "bot.brief.open", when: "!terminalFocus" },
]);

function MountedPalette() {
  useCommandPaletteMount();
  const ambient = useBotAmbientState();
  return <div data-ambient-open={String(ambient.open)} />;
}

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
  closeBotAmbientSheet();
}

describe("command palette shortcuts", () => {
  it("open the palette while it is mounted, keep it open on repeat, and it closes when it unmounts", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    const repeatEvent = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await screen.rerender(<div />);
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("toggles the Bot floating panel with mod+. and toggles the daily brief route with mod+shift+.", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    // Opening the floating panel closes the command palette if it was open.
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        code: "Period",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-ambient-open="true"]')).not.toBeNull();
    });

    // mod+shift+. closes the floating panel and navigates to /bot (daily brief).
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ">",
        code: "Period",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/bot");
      expect(screen.container.querySelector('[data-ambient-open="false"]')).not.toBeNull();
    });

    // Pressing mod+shift+. again on /bot returns to the previous route.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ">",
        code: "Period",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/");
    });
  });
});
