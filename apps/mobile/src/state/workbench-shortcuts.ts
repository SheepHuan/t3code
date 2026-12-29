import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import type { SettingsPageTarget } from "../features/settings/components/settings-page-targets";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";
import {
  sanitizeWorkbenchPinnedSettings,
  toggleWorkbenchPinnedSetting,
  type WorkbenchPinnableSettingTarget,
} from "./workbench-shortcuts.logic";

export {
  getWorkbenchPinnableSetting,
  isWorkbenchPinnableSetting,
  WORKBENCH_PINNABLE_SETTINGS,
  type WorkbenchPinnableSetting,
  type WorkbenchPinnableSettingTarget,
} from "./workbench-shortcuts.logic";

export function useWorkbenchPinnedSettings() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const pinnedTargets = sanitizeWorkbenchPinnedSettings(
    AsyncResult.isSuccess(preferences) ? preferences.value.workbenchPinnedSettings : undefined,
  );
  const pinnedSet = new Set<string>(pinnedTargets);

  const togglePin = (target: WorkbenchPinnableSettingTarget) => {
    void save({
      transform: (current) => ({
        workbenchPinnedSettings: toggleWorkbenchPinnedSetting(
          current.workbenchPinnedSettings,
          target,
        ),
      }),
    });
  };

  const unpin = (target: WorkbenchPinnableSettingTarget) => {
    void save({
      transform: (current) => ({
        workbenchPinnedSettings: sanitizeWorkbenchPinnedSettings(
          current.workbenchPinnedSettings,
        ).filter((item) => item !== target),
      }),
    });
  };

  return {
    pinnedTargets,
    isPinned: (target: SettingsPageTarget | undefined) =>
      target !== undefined && pinnedSet.has(target),
    togglePin,
    unpin,
  };
}
