// Beets sync schedule: nightly window, a fixed morning time, or off.

import { Select } from "../components/Select";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import { SettingsRow } from "../pages/Settings/SettingsLayout";
import type { BeetsSchedule } from "./beetsSettings.ts";

const KINDS = [
  { value: "nightlyWindow", label: "Nightly window" },
  { value: "morningAt", label: "Every morning at" },
  { value: "off", label: "Off (manual only)" },
] as const;

type Kind = BeetsSchedule["kind"];

function defaultsFor(kind: Kind): BeetsSchedule {
  if (kind === "off") return { kind };
  if (kind === "morningAt") return { kind, hour: 6, minute: 0 };
  return { kind, startHour: 3, endHour: 5 };
}

function NumberField({
  id,
  label,
  value,
  max,
  onCommit,
}: {
  id: string;
  label: string;
  value: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  return (
    <SettingsCommitInput
      id={id}
      type="number"
      min={0}
      max={max}
      aria-label={label}
      value={String(value)}
      onCommit={(raw) => {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= max) onCommit(parsed);
      }}
    />
  );
}

export function ScheduleEditor({
  schedule,
  onChange,
}: {
  schedule: BeetsSchedule;
  onChange: (schedule: BeetsSchedule) => void;
}) {
  return (
    <SettingsRow
      label="Sync schedule"
      htmlFor="fork-beets-schedule"
      help="When Aurral previews (and, with auto-apply, applies) the Beets library sync. Hours are server-local."
    >
      <Select<Kind>
        id="fork-beets-schedule"
        aria-label="Sync schedule"
        value={schedule.kind}
        options={KINDS}
        onChange={(kind) => onChange(defaultsFor(kind))}
      />
      {schedule.kind === "nightlyWindow" ? (
        <>
          <NumberField
            id="fork-beets-schedule-start"
            label="Window start hour"
            value={schedule.startHour}
            max={23}
            onCommit={(startHour) => onChange({ ...schedule, startHour })}
          />
          <NumberField
            id="fork-beets-schedule-end"
            label="Window end hour"
            value={schedule.endHour}
            max={23}
            onCommit={(endHour) => onChange({ ...schedule, endHour })}
          />
        </>
      ) : null}
      {schedule.kind === "morningAt" ? (
        <>
          <NumberField
            id="fork-beets-schedule-hour"
            label="Hour"
            value={schedule.hour}
            max={23}
            onCommit={(hour) => onChange({ ...schedule, hour })}
          />
          <NumberField
            id="fork-beets-schedule-minute"
            label="Minute"
            value={schedule.minute}
            max={59}
            onCommit={(minute) => onChange({ ...schedule, minute })}
          />
        </>
      ) : null}
    </SettingsRow>
  );
}
