import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import {
  availableThreadModel,
  buildModelOptions,
  resolveNewTaskModelSelection,
  savedThreadDefault,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { serverEnvironment } from "../../state/server";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

export function useThreadDefaultModels(targets: readonly ScopedMobileSettingsTarget[]) {
  const models = useMemo(
    () =>
      Atom.make((get) => {
        const catalogs = targets.map(({ environment, projectId, settings, workspaceRoot }) => {
          const config = serverConfigForCwd(
            get(serverEnvironment.configValueAtom(environment.environmentId)),
            workspaceRoot ?? null,
          );
          const { saved, resolved } = savedThreadDefault(settings, projectId);
          // Automatic defaults can name different accounts even when every saved value is null.
          const effective =
            resolved ??
            resolveNewTaskModelSelection({
              draftSelection: null,
              projectDefaultSelection: null,
              stickySelection: null,
              modelOptions: buildModelOptions(config, null, undefined, projectId),
            });
          return {
            label: environment.label,
            config,
            settings,
            projectId,
            model: { saved, effective },
            unavailable:
              config !== null &&
              (!effective || !availableThreadModel(config, projectId, effective)),
          };
        });
        const first = catalogs[0]?.model;
        return {
          catalogs,
          model: catalogs.every(({ model }) => Equal.equals(model, first)) ? first : undefined,
          unavailable: catalogs
            .filter(({ unavailable }) => unavailable)
            .map(({ label }) => label)
            .join(", "),
        };
      }),
    [targets],
  );
  return useAtomValue(models);
}
