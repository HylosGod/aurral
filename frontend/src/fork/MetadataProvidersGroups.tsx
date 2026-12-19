// Fork settings UI: metadata providers (core + `beets:*`), the Beets connection,
// the Beets outside index, Beets jobs, library fixes and clean-version
// stripping. Rendered inside the upstream Metadata section
// (frontend/src/pages/Settings/sections/MetadataSection.tsx, a listed wiring point).

import "./fork.css";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../components/DotLoader";
import PillToggle from "../components/PillToggle";
import { Select } from "../components/Select";
import { useToast } from "../contexts/ToastContext";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsRow,
} from "../pages/Settings/SettingsLayout";
import { ArtistCreditPreview } from "./ArtistCreditPreview.tsx";
import { BeetsJobsPanel } from "./BeetsJobsPanel.tsx";
import { readBeetsSettings, type BeetsSettings, type ConnectorMode } from "./beetsSettings.ts";
import { CleanVersionPanel } from "./CleanVersionPanel.tsx";
import { errorText } from "./forkUi.ts";
import { IdCorrectionPanel, PathFixPanel } from "./LibraryFixes.tsx";
import { DuplicatesPanel } from "./DuplicatesPanel.tsx";
import { FolderListEditor, MappingEditor } from "./MappingEditor.tsx";
import { forkClient } from "./metadataProvidersClient.ts";
import {
  PROVIDERS_KEY,
  ProviderOrderList,
  providersApi,
  type ProviderList,
} from "./ProviderList.tsx";
import { ScheduleEditor } from "./ScheduleEditor.tsx";

const beetsSourceApi = forkClient["outside-index"].beets;

type BeetsSource = InferResponseType<typeof beetsSourceApi.$get, 200>;
type Preview = InferResponseType<typeof beetsSourceApi.preview.$post, 200>["preview"];

const BEETS_SOURCE_KEY = ["fork", "outside-index", "beets"] as const;

function beetsSummary(beets: ProviderList["beets"]) {
  if (!beets.found) return beets.error ?? "No `beet` found.";
  if (beets.error) return `${beets.path ?? "beet"}: ${beets.error}`;
  const loaded = Object.values(beets.plugins).flat();
  const where = beets.container ? `in container ${beets.container}` : `at ${beets.path ?? "?"}`;
  return `Beets ${beets.version ?? "?"} ${where} (found via ${beets.foundVia ?? "?"}), ${loaded.length} plugins loaded.`;
}

function PluginKinds({ beets }: { beets: ProviderList["beets"] }) {
  const rows = Object.entries(beets.plugins).filter(([, names]) => names.length > 0);
  return (
    <>
      {rows.map(([kind, names]) => (
        <SettingsRow key={kind} label={`Beets ${kind} plugins`} help={names.join(", ")} />
      ))}
      {beets.installedNotEnabled.length ? (
        <SettingsRow
          label="Installed, not enabled in your Beets"
          help={`${beets.installedNotEnabled.join(", ")}. Aurral can turn these on for its own runs (overlay) without touching your config.`}
        />
      ) : null}
      {beets.warnings.length ? (
        <SettingsRow label="Notes" help={beets.warnings.join(" ")} tone="warning" />
      ) : null}
    </>
  );
}

function BeetsStatus({ beets }: { beets: ProviderList["beets"] }) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => parseResponse(providersApi.beets.refresh.$post()),
    onSuccess: (data) => queryClient.setQueryData(PROVIDERS_KEY, data),
  });
  return (
    <>
      <SettingsRow
        label="Status"
        help={beetsSummary(beets)}
        tone={beets.found && !beets.error ? "default" : "warning"}
      />
      <PluginKinds beets={beets} />
      <SettingsActions
        status={
          refresh.isError
            ? { tone: "error", message: errorText(refresh.error, "Refresh failed") }
            : null
        }
      >
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          {refresh.isPending ? "Checking…" : "Check Beets again"}
        </button>
      </SettingsActions>
    </>
  );
}

function useSaveBeetsSource() {
  const queryClient = useQueryClient();
  const { showError } = useToast();
  return useMutation({
    mutationFn: (json: { enabled?: boolean; settings?: BeetsSettings }) =>
      parseResponse(beetsSourceApi.$put({ json })),
    onSuccess: (data) => queryClient.setQueryData(BEETS_SOURCE_KEY, data),
    onSettled: () => queryClient.invalidateQueries({ queryKey: PROVIDERS_KEY }),
    onError: (error) => showError(errorText(error, "Couldn't save the Beets settings")),
  });
}

const MODES = [
  { value: "auto", label: "Auto-detect" },
  { value: "executable", label: "beet on this machine" },
  { value: "container", label: "beet in a container (podman/docker exec)" },
  { value: "mountOnly", label: "Mounted files only (config + library.db)" },
] as const;

function PathRow({
  id,
  label,
  help,
  value,
  onCommit,
}: {
  id: string;
  label: string;
  help: string;
  value: string;
  onCommit: (value: string) => void;
}) {
  return (
    <SettingsRow label={label} htmlFor={id} help={help}>
      <SettingsCommitInput
        id={id}
        type="text"
        autoComplete="off"
        value={value}
        onCommit={onCommit}
      />
    </SettingsRow>
  );
}

function ExecutableFields({
  settings,
  setConnector,
}: {
  settings: BeetsSettings;
  setConnector: (patch: Partial<BeetsSettings["connector"]>) => void;
}) {
  return (
    <>
      <PathRow
        id="fork-beets-path"
        label="beet executable"
        help='Empty = auto-detect (PATH, ~/.local/bin, venv). A wrapper script such as `podman exec plex beet "$@"` works too. Aurral never installs Beets.'
        value={settings.connector.beetPath}
        onCommit={(beetPath) => setConnector({ beetPath })}
      />
      <PathRow
        id="fork-beets-venv"
        label="Beets venv"
        help="Optional Python venv your Beets lives in."
        value={settings.connector.venvPath}
        onCommit={(venvPath) => setConnector({ venvPath })}
      />
    </>
  );
}

function ContainerFields({
  settings,
  setConnector,
}: {
  settings: BeetsSettings;
  setConnector: (patch: Partial<BeetsSettings["connector"]>) => void;
}) {
  return (
    <>
      <PathRow
        id="fork-beets-runtime"
        label="Container runtime"
        help="podman or docker (the program Aurral runs `exec` with)."
        value={settings.connector.containerRuntime}
        onCommit={(containerRuntime) => setConnector({ containerRuntime })}
      />
      <PathRow
        id="fork-beets-container"
        label="Container name"
        help="The container your Beets runs in, e.g. plex."
        value={settings.connector.containerName}
        onCommit={(containerName) => setConnector({ containerName })}
      />
      <MappingEditor
        id="fork-beets-container-map"
        label="Container paths"
        help="How container paths map to paths Aurral sees (e.g. /beets/config → /mnt/big_d/Beets/config)."
        fromLabel="Inside the container"
        toLabel="On this machine"
        mappings={settings.connector.containerPathMappings}
        onChange={(containerPathMappings) => setConnector({ containerPathMappings })}
      />
    </>
  );
}

function BeetsConnectionFields({ source }: { source: BeetsSource }) {
  const save = useSaveBeetsSource();
  const settings = readBeetsSettings(source.settings);
  const mode = settings.connector.mode;
  const setConnector = (patch: Partial<BeetsSettings["connector"]>) =>
    save.mutate({ settings: { ...settings, connector: { ...settings.connector, ...patch } } });
  return (
    <>
      <SettingsRow label="How to reach Beets" htmlFor="fork-beets-mode">
        <Select<ConnectorMode>
          id="fork-beets-mode"
          aria-label="How to reach Beets"
          value={mode}
          options={MODES}
          onChange={(next) => setConnector({ mode: next })}
        />
      </SettingsRow>
      {mode === "auto" || mode === "executable" ? (
        <ExecutableFields settings={settings} setConnector={setConnector} />
      ) : null}
      {mode === "container" ? (
        <ContainerFields settings={settings} setConnector={setConnector} />
      ) : null}
      {mode === "mountOnly" ? (
        <PathRow
          id="fork-beets-mount"
          label="Beets config folder"
          help="Folder holding your config.yaml and library.db. Read only; no Beets commands run in this mode, so jobs are off."
          value={settings.connector.mountConfigDir}
          onCommit={(mountConfigDir) => setConnector({ mountConfigDir })}
        />
      ) : (
        <PathRow
          id="fork-beets-config"
          label="Your Beets config"
          help="Optional. Read only; Aurral never edits it."
          value={settings.connector.userConfigPath}
          onCommit={(userConfigPath) => setConnector({ userConfigPath })}
        />
      )}
      {mode === "mountOnly" ? null : (
        <SettingsRow
          label="Read `beet config`"
          htmlFor="fork-beets-read-config"
          help="Also reads your effective config to find library.db and configured plugins."
        >
          <PillToggle
            id="fork-beets-read-config"
            aria-label="Read beet config"
            checked={settings.connector.readEffectiveConfig}
            onChange={(event) => setConnector({ readEffectiveConfig: event.target.checked })}
          />
        </SettingsRow>
      )}
      <PathRow
        id="fork-beets-library"
        label="Beets library.db"
        help="Empty = from your Beets config, then Beets' default. Opened read-only."
        value={settings.libraryDbPath}
        onCommit={(libraryDbPath) => save.mutate({ settings: { ...settings, libraryDbPath } })}
      />
    </>
  );
}

function PreviewSummary({ preview }: { preview: Preview }) {
  const { summary } = preview;
  return (
    <SettingsRow
      label="Preview"
      help={`${summary.adds} to add, ${summary.changes} to change (${summary.moves} moved), ${summary.removes} to remove, ${summary.unchanged} unchanged. ${summary.newlyIdentified} newly identified by Beets; ${summary.identifiedTotal} identified in total. Read via ${preview.readVia}.`}
      tone={summary.dbError ? "warning" : "default"}
    />
  );
}

function BeetsSyncControls({ source }: { source: BeetsSource }) {
  const queryClient = useQueryClient();
  const [preview, setPreview] = useState<Preview | null>(null);
  const settled = () => queryClient.invalidateQueries({ queryKey: BEETS_SOURCE_KEY });
  const runPreview = useMutation({
    mutationFn: () => parseResponse(beetsSourceApi.preview.$post()),
    onSuccess: (data) => setPreview(data.preview),
    onSettled: settled,
  });
  const apply = useMutation({
    mutationFn: (hash: string) => parseResponse(beetsSourceApi.apply.$post({ json: { hash } })),
    onSuccess: () => setPreview(null),
    onSettled: settled,
  });
  const hash = preview?.hash ?? null;
  const failure = runPreview.error ?? apply.error;
  return (
    <>
      {preview ? <PreviewSummary preview={preview} /> : null}
      <SettingsActions
        status={failure ? { tone: "error", message: errorText(failure, "Sync failed") } : null}
      >
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!source.enabled || runPreview.isPending}
          onClick={() => runPreview.mutate()}
        >
          {runPreview.isPending ? "Reading Beets…" : "Preview sync"}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!hash || apply.isPending}
          onClick={() => hash && apply.mutate(hash)}
        >
          {apply.isPending ? "Applying…" : "Apply preview"}
        </button>
      </SettingsActions>
    </>
  );
}

function OutsideIndexGroup({ source }: { source: BeetsSource }) {
  const save = useSaveBeetsSource();
  const settings = readBeetsSettings(source.settings);
  const update = (patch: Partial<BeetsSettings>) =>
    save.mutate({ settings: { ...settings, ...patch } });
  return (
    <SettingsGroup
      title="Outside indexes"
      note="Beets' library feeds Aurral: tracks Beets identified are marked so Aurral's provider cascade skips them, and Clean up Library leaves their tags alone. Preview first; nothing is applied without you unless auto-apply is on."
    >
      <SettingsRow
        label="Beets library sync"
        htmlFor="fork-outside-beets"
        help="Previews what Beets added, changed or removed on the schedule below."
      >
        <PillToggle
          id="fork-outside-beets"
          aria-label="Beets library sync"
          checked={source.enabled}
          onChange={(event) => save.mutate({ enabled: event.target.checked })}
        />
      </SettingsRow>
      <ScheduleEditor schedule={settings.schedule} onChange={(schedule) => update({ schedule })} />
      <SettingsRow label="Apply without asking" htmlFor="fork-outside-beets-auto">
        <PillToggle
          id="fork-outside-beets-auto"
          aria-label="Apply without asking"
          checked={settings.autoApply}
          onChange={(event) => update({ autoApply: event.target.checked })}
        />
      </SettingsRow>
      <MappingEditor
        id="fork-beets-path-map"
        label="Path mappings"
        help="When Beets stores paths differently from Aurral (e.g. /mnt/music/BigD in Beets, /music/BigD in Aurral)."
        fromLabel="Beets path"
        toLabel="Aurral path"
        mappings={settings.pathMappings}
        onChange={(pathMappings) => update({ pathMappings })}
      />
      <SettingsRow
        label="Leave Beets folders out of Aurral's scans"
        htmlFor="fork-beets-exclude"
        help="Off by default. When on, files in the folders below are skipped by library scans and show as unavailable in Aurral."
      >
        <PillToggle
          id="fork-beets-exclude"
          aria-label="Leave Beets folders out of Aurral's scans"
          checked={settings.excludeBeetsFolders}
          onChange={(event) => update({ excludeBeetsFolders: event.target.checked })}
        />
      </SettingsRow>
      {settings.excludeBeetsFolders ? (
        <FolderListEditor
          id="fork-beets-folders"
          label="Beets folders"
          help="Empty = your Beets music directory."
          folders={settings.beetsFolders}
          onChange={(beetsFolders) => update({ beetsFolders })}
        />
      ) : null}
      <BeetsSyncControls source={source} />
    </SettingsGroup>
  );
}

export function ForkMetadataProviders() {
  const providers = useQuery({
    queryKey: PROVIDERS_KEY,
    queryFn: ({ signal }) => parseResponse(providersApi.$get({}, { init: { signal } })),
  });
  const source = useQuery({
    queryKey: BEETS_SOURCE_KEY,
    queryFn: ({ signal }) => parseResponse(beetsSourceApi.$get({}, { init: { signal } })),
  });
  if (providers.isPending || source.isPending) return <DotLoader size="sm" />;
  if (providers.isError || source.isError)
    return (
      <SettingsNote tone="error">
        {errorText(providers.error ?? source.error, "Couldn't load metadata providers")}
      </SettingsNote>
    );
  return (
    <>
      <SettingsGroup
        title="Providers"
        note="Drag to set the order (top wins when sources disagree). Turn sources on or off. Beets entries come from the Beets you connect below and start off."
      >
        <ProviderOrderList providers={providers.data.providers} />
      </SettingsGroup>
      <ArtistCreditPreview />
      <SettingsGroup
        title="Beets connection"
        note="Bring your own Beets. Discovery runs only read-only `beet version` and `beet config`; library reads use `beet ls`/`beet export` or open library.db read-only."
      >
        <BeetsConnectionFields source={source.data} />
        <BeetsStatus beets={providers.data.beets} />
      </SettingsGroup>
      <OutsideIndexGroup source={source.data} />
      <BeetsJobsPanel />
      <IdCorrectionPanel />
      <PathFixPanel />
      <DuplicatesPanel />
      <CleanVersionPanel />
    </>
  );
}
