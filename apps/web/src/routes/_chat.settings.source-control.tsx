import { createFileRoute } from "@tanstack/react-router";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { SourceControlSettingsPanel } from "../components/settings/SourceControlSettings";
import { RequirementsSettings } from "../components/settings/RequirementsSettings";

export const Route = createFileRoute("/_chat/settings/source-control")({
  component: PlatformsAndIssuesSettingsPage,
});

function PlatformsAndIssuesSettingsPage() {
  return (
    <SettingsPageContainer>
      <SourceControlSettingsPanel view="platforms" embedded />
      <RequirementsSettings embedded />
    </SettingsPageContainer>
  );
}
