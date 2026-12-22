// Temp-folder space gate UI: a status banner for the Downloads (Activity)
// queue and a settings group for the Library section. The gate is always on;
// only its numbers and the temp folder path can be changed.

import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import { SettingsGroup, SettingsRow } from "../pages/Settings/SettingsLayout";
import { forkClient } from "./metadataProvidersClient.ts";
import { numberOf, recordOf, textOf } from "./forkUi.ts";
import { useForkSettings, useSaveForkSetting, settingOf } from "./useForkSettings.ts";
import "./fork.css";

const GB = 1024 ** 3;

export type SpaceGateView = {
  blocked: boolean;
  message: string;
  tempFolder: string;
  usedBytes: number;
  maxSizeBytes: number;
  freeBytes: number | null;
  freeFloorBytes: number | null;
  settings: {
    tempFolder: string;
    maxSizeGb: number;
    freeFloorGb: number;
    freeFloorPercent: number;
  };
};

export function readSpaceGateView(value: unknown): SpaceGateView | null {
  const gate = recordOf(recordOf(value).spaceGate);
  const message = textOf(gate.message);
  if (!message) return null;
  const settings = recordOf(gate.settings);
  return {
    blocked: gate.blocked === true,
    message,
    tempFolder: textOf(gate.tempFolder),
    usedBytes: numberOf(gate.usedBytes),
    maxSizeBytes: numberOf(gate.maxSizeBytes),
    freeBytes: nullableNumber(gate.freeBytes),
    freeFloorBytes: nullableNumber(gate.freeFloorBytes),
    settings: {
      tempFolder: textOf(settings.tempFolder),
      maxSizeGb: numberOf(settings.maxSizeGb, 50),
      freeFloorGb: numberOf(settings.freeFloorGb, 5),
      freeFloorPercent: numberOf(settings.freeFloorPercent, 5),
    },
  };
}

function useSpaceGate() {
  return useQuery({
    queryKey: ["fork", "space-gate"],
    queryFn: async ({ signal }) =>
      readSpaceGateView(
        await parseResponse(forkClient["space-gate"].$get({}, { init: { signal } })),
      ),
    refetchInterval: 30_000,
  });
}

const nullableNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const gb = (bytes: number | null) => (bytes === null ? "unknown" : `${(bytes / GB).toFixed(1)} GB`);

export function SpaceGateBanner() {
  const { data } = useSpaceGate();
  if (!data?.blocked) return null;
  return (
    <p className="activity-paused fork-space-gate" role="status">
      {data.message}
    </p>
  );
}

export function SpaceGateSettingsGroup() {
  const status = useSpaceGate();
  const settings = useForkSettings();
  const save = useSaveForkSetting("spaceGate");
  const stored = recordOf(settingOf(settings.data, "spaceGate"));
  const current = {
    tempFolder: textOf(stored.tempFolder),
    maxSizeGb: numberOf(stored.maxSizeGb) || 50,
    freeFloorGb: numberOf(stored.freeFloorGb) || 5,
    freeFloorPercent: numberOf(stored.freeFloorPercent) || 5,
  };
  const update = (patch: Partial<typeof current>) => save.mutate({ ...current, ...patch });
  const view = status.data;
  return (
    <SettingsGroup
      title="Temp download folder space gate"
      note="Always on. It holds new downloads when the temp download folder reaches its limit or the free space on its drive drops below the floor. Only the numbers can be changed."
    >
      <SettingsRow label="Status" stack>
        <p
          className={view?.blocked ? "fork-space-gate is-blocked" : "fork-space-gate"}
          role="status"
        >
          {view ? view.message : "Checking…"}
        </p>
      </SettingsRow>
      <SpaceGateFields current={current} update={update} view={view} />
    </SettingsGroup>
  );
}

type GateNumbers = SpaceGateView["settings"];

function SpaceGateFields({
  current,
  update,
  view,
}: {
  current: GateNumbers;
  update: (patch: Partial<GateNumbers>) => void;
  view: SpaceGateView | null | undefined;
}) {
  const number = (value: string, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return (
    <>
      <SettingsRow
        label="Temp download folder"
        htmlFor="fork-space-gate-folder"
        help={`Empty = Aurral's staging folder. Now watching: ${view?.tempFolder ?? "…"}`}
      >
        <SettingsCommitInput
          id="fork-space-gate-folder"
          value={current.tempFolder}
          onCommit={(tempFolder) => update({ tempFolder })}
        />
      </SettingsRow>
      <SettingsRow
        label="Temp download folder limit (GB)"
        htmlFor="fork-space-gate-max"
        help="1 to 100,000 GB."
      >
        <SettingsCommitInput
          id="fork-space-gate-max"
          type="number"
          value={String(current.maxSizeGb)}
          onCommit={(value) => update({ maxSizeGb: number(value, current.maxSizeGb) })}
        />
      </SettingsRow>
      <SettingsRow
        label="Keep free on this drive (GB)"
        htmlFor="fork-space-gate-floor"
        help="At least 1 GB."
      >
        <SettingsCommitInput
          id="fork-space-gate-floor"
          type="number"
          value={String(current.freeFloorGb)}
          onCommit={(value) => update({ freeFloorGb: number(value, current.freeFloorGb) })}
        />
      </SettingsRow>
      <SettingsRow
        label="Keep free on this drive (%)"
        htmlFor="fork-space-gate-percent"
        help={`The floor is whichever is larger, GB or %. Now: ${gb(view?.freeFloorBytes ?? null)} free required, ${gb(view?.freeBytes ?? null)} free.`}
      >
        <SettingsCommitInput
          id="fork-space-gate-percent"
          type="number"
          value={String(current.freeFloorPercent)}
          onCommit={(value) =>
            update({ freeFloorPercent: number(value, current.freeFloorPercent) })
          }
        />
      </SettingsRow>
    </>
  );
}
