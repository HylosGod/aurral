// Editors for path mappings (from -> to) and a list of folders. Each change
// commits the whole list.

import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import { SettingsRow } from "../pages/Settings/SettingsLayout";
import type { PathMapping } from "./beetsSettings.ts";

export function MappingEditor({
  id,
  label,
  help,
  fromLabel,
  toLabel,
  mappings,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  fromLabel: string;
  toLabel: string;
  mappings: PathMapping[];
  onChange: (mappings: PathMapping[]) => void;
}) {
  const update = (index: number, patch: Partial<PathMapping>) =>
    onChange(mappings.map((mapping, at) => (at === index ? { ...mapping, ...patch } : mapping)));
  return (
    <>
      <SettingsRow label={label} help={help}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={mappings.length >= 20}
          onClick={() => onChange([...mappings, { from: "", to: "" }])}
        >
          Add mapping
        </button>
      </SettingsRow>
      {mappings.map((mapping, index) => (
        <SettingsRow key={`${id}-${String(index)}`}>
          <div className="fork-mapping">
            <SettingsCommitInput
              id={`${id}-${String(index)}-from`}
              aria-label={`${label} ${String(index + 1)}: ${fromLabel}`}
              placeholder={fromLabel}
              autoComplete="off"
              value={mapping.from}
              onCommit={(from) => update(index, { from })}
            />
            <span aria-hidden="true">→</span>
            <SettingsCommitInput
              id={`${id}-${String(index)}-to`}
              aria-label={`${label} ${String(index + 1)}: ${toLabel}`}
              placeholder={toLabel}
              autoComplete="off"
              value={mapping.to}
              onCommit={(to) => update(index, { to })}
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label={`Remove ${label} ${String(index + 1)}`}
              onClick={() => onChange(mappings.filter((_, at) => at !== index))}
            >
              Remove
            </button>
          </div>
        </SettingsRow>
      ))}
    </>
  );
}

export function FolderListEditor({
  id,
  label,
  help,
  folders,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  folders: string[];
  onChange: (folders: string[]) => void;
}) {
  return (
    <SettingsRow label={label} htmlFor={id} help={help}>
      <SettingsCommitInput
        id={id}
        autoComplete="off"
        placeholder="/mnt/music/BigD, /mnt/music/Other"
        value={folders.join(", ")}
        onCommit={(value) =>
          onChange(
            value
              .split(",")
              .map((folder) => folder.trim())
              .filter(Boolean),
          )
        }
      />
    </SettingsRow>
  );
}
