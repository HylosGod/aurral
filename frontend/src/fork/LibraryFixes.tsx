// ID correction (Beets IDs -> aurral.db) and the old-path fix, both through
// the shared preview -> approve -> apply -> revert panel.

import { useState } from "react";
import { parseResponse } from "hono/client";
import PillToggle from "../components/PillToggle";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import { SettingsRow } from "../pages/Settings/SettingsLayout";
import { ChangeRunPanel, type ChangeRunApi } from "./ChangeRunPanel.tsx";
import { forkClient } from "./metadataProvidersClient.ts";

const idApi = forkClient["id-correction"];
const pathApi = forkClient["path-fix"];

function Toggle({
  id,
  label,
  help,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <SettingsRow label={label} htmlFor={id} help={help}>
      <PillToggle
        id={id}
        aria-label={label}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </SettingsRow>
  );
}

export function IdCorrectionPanel() {
  const [options, setOptions] = useState({ overwrite: false, albums: true, artists: false });
  const api: ChangeRunApi = {
    key: ["fork", "id-correction"],
    list: (signal) => parseResponse(idApi.$get({}, { init: { signal } })),
    preview: () => parseResponse(idApi.preview.$post({ json: options })),
    apply: (json) => parseResponse(idApi.apply.$post({ json })),
    revert: (runId) =>
      parseResponse(idApi[":runId"].revert.$post({ param: { runId: String(runId) } })),
  };
  return (
    <ChangeRunPanel
      title="ID correction"
      note="Copies the MusicBrainz IDs Beets already found into Aurral's library, matched by file path. Aurral needs those IDs to match albums, upgrades and replacements to the right release. Conflicts are skipped, never merged; later scans keep the corrected IDs."
      api={api}
      controls={
        <>
          <Toggle
            id="fork-idfix-overwrite"
            label="Replace IDs Aurral already has"
            help="Off: only fill missing IDs. On: Beets' IDs win where the two disagree."
            checked={options.overwrite}
            onChange={(overwrite) => setOptions({ ...options, overwrite })}
          />
          <Toggle
            id="fork-idfix-albums"
            label="Albums too"
            help="Release and release-group IDs, when every file of the album agrees."
            checked={options.albums}
            onChange={(albums) => setOptions({ ...options, albums })}
          />
          <Toggle
            id="fork-idfix-artists"
            label="Artists too"
            help="Artist IDs, when every file agrees. Various Artists is never touched."
            checked={options.artists}
            onChange={(artists) => setOptions({ ...options, artists })}
          />
        </>
      }
    />
  );
}

export function PathFixPanel() {
  const [options, setOptions] = useState({
    from: "/run/media/user/Music",
    to: "/mnt/music",
    checkDisk: false,
  });
  const api: ChangeRunApi = {
    key: ["fork", "path-fix"],
    list: (signal) => parseResponse(pathApi.$get({}, { init: { signal } })),
    preview: () => parseResponse(pathApi.preview.$post({ json: options })),
    apply: (json) => parseResponse(pathApi.apply.$post({ json })),
    revert: (runId) =>
      parseResponse(pathApi[":runId"].revert.$post({ param: { runId: String(runId) } })),
  };
  return (
    <ChangeRunPanel
      title="Fix old file paths"
      note="Rewrites stored file paths that start with an old folder (for example a removable-drive mount) to the folder the files live in now. Rows whose new path is already taken are skipped."
      api={api}
      controls={
        <>
          <SettingsRow label="Old folder" htmlFor="fork-pathfix-from">
            <SettingsCommitInput
              id="fork-pathfix-from"
              autoComplete="off"
              value={options.from}
              onCommit={(from) => setOptions({ ...options, from })}
            />
          </SettingsRow>
          <SettingsRow label="New folder" htmlFor="fork-pathfix-to">
            <SettingsCommitInput
              id="fork-pathfix-to"
              autoComplete="off"
              value={options.to}
              onCommit={(to) => setOptions({ ...options, to })}
            />
          </SettingsRow>
          <Toggle
            id="fork-pathfix-check"
            label="Only where the file exists at the new path"
            help="Checks each new path on disk during the preview."
            checked={options.checkDisk}
            onChange={(checkDisk) => setOptions({ ...options, checkDisk })}
          />
        </>
      }
    />
  );
}
