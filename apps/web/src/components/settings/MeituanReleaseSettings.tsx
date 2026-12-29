import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { ReleaseRepairLimit, ReleaseSource } from "../MeituanReleaseFields";
import type { ReleaseDefaults, ReleasePreference } from "../meituanRelease.logic";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function MeituanReleaseSettings({
  environmentId,
  defaults,
  disabled,
}: {
  environmentId: EnvironmentId;
  defaults: ReleaseDefaults;
  disabled: boolean;
}) {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const entries = Object.entries(defaults);
  async function save(repository: string, value: ReleasePreference | null) {
    if (disabled || saving) return;
    const meituanReleaseDefaults = { ...defaults };
    if (value) meituanReleaseDefaults[repository] = value;
    else delete meituanReleaseDefaults[repository];
    setSaving(true);
    const result = await update({ environmentId, input: { patch: { meituanReleaseDefaults } } });
    setSaving(false);
    if (result._tag === "Success") setEditing(null);
  }
  return (
    <SettingsSection title={gt`Prepare release`}>
      {entries.length === 0 && (
        <p className="p-4 text-sm text-muted-foreground">
          {gt`Start a release workflow from Project scripts to remember your choices for each repository.`}
        </p>
      )}
      {entries.map(([repository, value]) => (
        <SettingsRow
          key={repository}
          serverScoped
          settingKeys={["meituanReleaseDefaults"]}
          title={
            <span data-privacy="project" className="wrap-anywhere">
              {repository}
            </span>
          }
          description={
            editing !== repository ? (
              <span className="grid gap-1">
                <span className="wrap-anywhere" data-privacy="project">
                  {value.releases.join(", ")}
                </span>
                <span>
                  {value.source === "master" ? "master" : gt`Latest tag`} ·{" "}
                  {gt`Max automatic CI fixes: ${{ limit: value.repairLimit }}`}
                </span>
              </span>
            ) : null
          }
          control={
            editing !== repository && (
              <Button
                size="xs"
                variant="outline"
                disabled={disabled || editing !== null}
                onClick={() => setEditing(repository)}
              >{gt`Edit`}</Button>
            )
          }
        >
          {editing === repository && (
            <ReleaseEditor
              value={value}
              disabled={disabled || saving}
              onSave={(next) => void save(repository, next)}
              onCancel={() => setEditing(null)}
            />
          )}
        </SettingsRow>
      ))}
    </SettingsSection>
  );
}

function ReleaseEditor({
  value,
  disabled,
  onSave,
  onCancel,
}: {
  value: ReleasePreference;
  disabled: boolean;
  onSave: (value: ReleasePreference | null) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(value.releases.join("\n"));
  const [source, setSource] = useState(value.source);
  const [repairLimit, setLimit] = useState(value.repairLimit);
  const releases = [...new Set(text.split(/[\s,，]+/u).filter(Boolean))];
  return (
    <fieldset disabled={disabled} className="grid w-full min-w-0 gap-3">
      <label className="grid gap-1.5 text-sm">
        {gt`Release items, one per line`}
        <Textarea
          size="sm"
          data-privacy="project"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <ReleaseSource value={source} onChange={setSource} />
      <ReleaseRepairLimit value={repairLimit} onChange={setLimit} />
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          onClick={() => onSave(null)}
        >{gt`Forget repository`}</Button>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={onCancel}>{gt`Cancel`}</Button>
          <Button
            size="sm"
            disabled={releases.length === 0 || releases.length > 100}
            onClick={() => onSave({ releases, source, repairLimit })}
          >{gt`Save`}</Button>
        </div>
      </div>
    </fieldset>
  );
}
