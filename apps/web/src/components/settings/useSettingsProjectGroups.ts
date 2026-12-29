import { isMultiRootProject } from "@t3tools/client-runtime/state/repository-scope-picker";
import { useMessages } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useProjects } from "../../state/entities";

function useBuiltSettingsProjectGroups(includeMultiRoot: boolean) {
  const allProjects = useProjects();
  const projects = includeMultiRoot
    ? allProjects
    : allProjects.filter((project) => !isMultiRootProject(project));
  // Avoid object selector identities that rebuild groups and every settings row on each write.
  const sidebarProjectGroupingMode = useClientSettings(
    (settings) => settings.sidebarProjectGroupingMode,
  );
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const m = useMessages();
  return buildSidebarProjectSnapshots(
    {
      projects,
      settings: { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
    },
    m,
  ).sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function useSettingsProjectGroups() {
  return useBuiltSettingsProjectGroups(false);
}

/** Includes legacy multi-root containers so explicit deep links still resolve. */
export function useAllSettingsProjectGroups() {
  return useBuiltSettingsProjectGroups(true);
}
