// The Beets outside-index settings as the server stores them
// (backend/fork/routes/metadataProviders.ts beetsSettingsSchema). The PUT
// replaces the whole object, so every field is read back here; a missing field
// would otherwise reset to its default on the next save.

import { isRecord, listOf, numberOf, recordOf, stringsOf, textOf } from "./forkUi.ts";

export type ConnectorMode = "auto" | "executable" | "container" | "mountOnly";
export type PathMapping = { from: string; to: string };
export type BeetsSchedule =
  | { kind: "nightlyWindow"; startHour: number; endHour: number }
  | { kind: "morningAt"; hour: number; minute: number }
  | { kind: "off" };

export type BeetsSettings = {
  connector: {
    mode: ConnectorMode;
    beetPath: string;
    venvPath: string;
    userConfigPath: string;
    readEffectiveConfig: boolean;
    containerRuntime: string;
    containerName: string;
    containerPathMappings: PathMapping[];
    mountConfigDir: string;
    probeInstalledPlugins: boolean;
  };
  libraryDbPath: string;
  pathMappings: PathMapping[];
  schedule: BeetsSchedule;
  autoApply: boolean;
  excludeBeetsFolders: boolean;
  beetsFolders: string[];
};

export const DEFAULT_BEETS_SETTINGS: BeetsSettings = {
  connector: {
    mode: "auto",
    beetPath: "",
    venvPath: "",
    userConfigPath: "",
    readEffectiveConfig: false,
    containerRuntime: "podman",
    containerName: "",
    containerPathMappings: [],
    mountConfigDir: "",
    probeInstalledPlugins: false,
  },
  libraryDbPath: "",
  pathMappings: [],
  schedule: { kind: "nightlyWindow", startHour: 3, endHour: 5 },
  autoApply: false,
  excludeBeetsFolders: false,
  beetsFolders: [],
};

const MODES: readonly ConnectorMode[] = ["auto", "executable", "container", "mountOnly"];
const isMode = (value: unknown): value is ConnectorMode => MODES.some((mode) => mode === value);

export const readMappings = (value: unknown): PathMapping[] =>
  listOf(value).flatMap((entry) =>
    isRecord(entry) ? [{ from: textOf(entry.from), to: textOf(entry.to) }] : [],
  );

export function readSchedule(value: unknown): BeetsSchedule {
  const raw = recordOf(value);
  if (raw.kind === "off") return { kind: "off" };
  if (raw.kind === "morningAt")
    return { kind: "morningAt", hour: numberOf(raw.hour, 6), minute: numberOf(raw.minute, 0) };
  return {
    kind: "nightlyWindow",
    startHour: numberOf(raw.startHour, 3),
    endHour: numberOf(raw.endHour, 5),
  };
}

function readConnector(value: unknown): BeetsSettings["connector"] {
  const raw = recordOf(value);
  const defaults = DEFAULT_BEETS_SETTINGS.connector;
  return {
    mode: isMode(raw.mode) ? raw.mode : "auto",
    beetPath: textOf(raw.beetPath),
    venvPath: textOf(raw.venvPath),
    userConfigPath: textOf(raw.userConfigPath),
    readEffectiveConfig: raw.readEffectiveConfig === true,
    containerRuntime:
      textOf(raw.containerRuntime, defaults.containerRuntime) || defaults.containerRuntime,
    containerName: textOf(raw.containerName),
    containerPathMappings: readMappings(raw.containerPathMappings),
    mountConfigDir: textOf(raw.mountConfigDir),
    probeInstalledPlugins: raw.probeInstalledPlugins === true,
  };
}

/** The server already validated these settings; read them back defensively without casts. */
export function readBeetsSettings(raw: unknown): BeetsSettings {
  if (!isRecord(raw)) return DEFAULT_BEETS_SETTINGS;
  return {
    connector: readConnector(raw.connector),
    libraryDbPath: textOf(raw.libraryDbPath),
    pathMappings: readMappings(raw.pathMappings),
    schedule: readSchedule(raw.schedule),
    autoApply: raw.autoApply === true,
    excludeBeetsFolders: raw.excludeBeetsFolders === true,
    beetsFolders: stringsOf(raw.beetsFolders),
  };
}
