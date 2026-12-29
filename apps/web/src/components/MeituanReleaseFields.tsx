import { useGT } from "gt-react";
import type { ReleasePreference } from "./meituanRelease.logic";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

export function ReleaseSource({
  value,
  onChange,
}: {
  value: ReleasePreference["source"];
  onChange: (value: ReleasePreference["source"]) => void;
}) {
  const gt = useGT();
  const label = gt`Build from`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>{label}</span>
      <ToggleGroup
        aria-label={label}
        value={[value]}
        onValueChange={([next]) => {
          if (next === "master" || next === "latest-tag") onChange(next);
        }}
      >
        <Toggle value="master">{"master"}</Toggle>
        <Toggle value="latest-tag">{gt`Latest tag`}</Toggle>
      </ToggleGroup>
    </div>
  );
}

export function ReleaseRepairLimit({
  value,
  onChange,
}: {
  value: number;
  onChange: (value: number) => void;
}) {
  const gt = useGT();
  const label = gt`Max automatic CI fixes`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>{label}</span>
      <ToggleGroup
        aria-label={label}
        value={[String(value)]}
        onValueChange={([next]) => {
          if (next !== undefined) onChange(Number(next));
        }}
      >
        {[0, 1, 2, 3, 4, 5].map((limit) => (
          <Toggle key={limit} value={String(limit)}>
            {limit}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}
