import { parseMeituanReleaseWindow } from "@t3tools/contracts";
import { T } from "gt-react";
import { Input } from "../ui/input";

export function MeituanReleaseWindow({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const [start = "", end = ""] = value.split("~").map((part) => part.trim());
  const invalid = start && end && !parseMeituanReleaseWindow(value);
  return (
    <fieldset className="my-2 min-w-0" disabled={disabled}>
      <legend className="text-xs text-muted-foreground">
        <T>Release window (Beijing time)</T>
      </legend>
      <div className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-2">
        <label className="grid min-w-0 gap-1 text-xs">
          <T>Start time</T>
          <Input
            nativeInput
            type="datetime-local"
            value={start}
            onChange={(event) => onChange(event.currentTarget.value + " ~ " + end)}
          />
        </label>
        <label className="grid min-w-0 gap-1 text-xs">
          <T>End time</T>
          <Input
            nativeInput
            type="datetime-local"
            value={end}
            min={start || undefined}
            onChange={(event) => onChange(start + " ~ " + event.currentTarget.value)}
          />
        </label>
      </div>
      {invalid ? (
        <p role="alert" className="mt-1 text-xs text-destructive">
          <T>End time must be after start time.</T>
        </p>
      ) : null}
    </fieldset>
  );
}
