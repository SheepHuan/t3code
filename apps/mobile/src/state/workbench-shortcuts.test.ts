import { describe, expect, it } from "vite-plus/test";

import {
  isWorkbenchPinnableSetting,
  sanitizeWorkbenchPinnedSettings,
  toggleWorkbenchPinnedSetting,
} from "./workbench-shortcuts.logic";

describe("workbench pinned settings shortcuts", () => {
  it("sanitizes unknown, duplicate, and non-pinnable targets while preserving pin order", () => {
    expect(
      sanitizeWorkbenchPinnedSettings([
        "SettingsProviderAccounts",
        "SettingsSkills",
        "SettingsWorktrees",
        "SettingsProviderAccounts",
        "UnknownTarget",
        "SettingsTools",
      ]),
    ).toEqual(["SettingsProviderAccounts", "SettingsWorktrees", "SettingsTools"]);
  });

  it("toggles targets in and out of the pinned list", () => {
    const added = toggleWorkbenchPinnedSetting([], "SettingsProviderAccounts");
    expect(added).toEqual(["SettingsProviderAccounts"]);

    const addedSecond = toggleWorkbenchPinnedSetting(added, "SettingsTools");
    expect(addedSecond).toEqual(["SettingsProviderAccounts", "SettingsTools"]);

    const removedFirst = toggleWorkbenchPinnedSetting(addedSecond, "SettingsProviderAccounts");
    expect(removedFirst).toEqual(["SettingsTools"]);
  });

  it("identifies only pure settings rows as pinnable", () => {
    expect(isWorkbenchPinnableSetting("SettingsProviderAccounts")).toBe(true);
    expect(isWorkbenchPinnableSetting("SettingsTools")).toBe(true);
    expect(isWorkbenchPinnableSetting("SettingsSkills")).toBe(false);
    expect(isWorkbenchPinnableSetting("SettingsScheduledTasks")).toBe(false);
    expect(isWorkbenchPinnableSetting(undefined)).toBe(false);
  });
});
