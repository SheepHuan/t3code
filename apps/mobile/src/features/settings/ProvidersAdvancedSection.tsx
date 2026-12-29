import {
  autoUpdateTargets,
  statusCheckLabel,
  statusCheckOptions,
  statusCheckPatch,
  statusCheckTargets,
} from "@t3tools/client-runtime/provider-advanced";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import type { SwitchTarget } from "@t3tools/client-runtime/scoped-switch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isManagedSettingPath, type ServerSettingsPatch } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { ScopedSettingChoice } from "./components/ScopedSettingChoice";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsSection } from "./components/SettingsSection";

const update = ({ environmentId }: ProvidersEnvironment, patch: ServerSettingsPatch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );

function providerUpdateChecksTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<SwitchTarget<ProvidersEnvironment>> {
  return environments.flatMap((environment) => {
    if (environment.config === null) return [];
    const policy = environment.config.managedPolicy;
    const lock = !environment.canWriteSettings
      ? msg("View only")
      : policy !== undefined && isManagedSettingPath(policy, "enableProviderUpdateChecks")
        ? msg`Managed by ${{ organization: policy.organization }}.`
        : null;
    return [
      {
        environment,
        on: environment.config.settings.enableProviderUpdateChecks,
        blocked: { on: lock, off: lock },
      },
    ];
  });
}

/** What every provider shares, for all environments in scope at once. */
export function ProvidersAdvancedSection({
  online,
}: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  // The write starts from the environment's settings now, not when the row last rendered.
  const current = (environment: ProvidersEnvironment) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environment.environmentId)) ??
    environment.config!.settings;
  const checks = statusCheckTargets(online);
  if (checks.length === 0) return null;
  return (
    <SettingsSection title={gt({ context: "settings section" })`Advanced`} separated>
      <ScopedSettingSwitch
        label={gt`Check provider updates`}
        description={gt`Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.`}
        targets={providerUpdateChecksTargets(online)}
        write={(environment, on) => update(environment, { enableProviderUpdateChecks: on })}
      />
      <ScopedSettingSwitch
        label={gt`Automatic updates`}
        description={gt`While no agent is working`}
        targets={autoUpdateTargets(online)}
        write={(environment, on) => update(environment, { autoUpdateProviders: on })}
      />
      <ScopedSettingChoice
        label={gt`Status checks`}
        targets={checks}
        options={statusCheckOptions(checks)}
        text={(seconds) => statusCheckLabel(seconds, m)}
        write={(environment, seconds) =>
          update(environment, statusCheckPatch(current(environment), seconds))
        }
      />
    </SettingsSection>
  );
}
