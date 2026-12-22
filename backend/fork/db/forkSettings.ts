// Small typed settings kept in fork.db (fork_settings). Each key has a parser
// that fills defaults, so a missing or damaged value never breaks a page.

import type Database from "better-sqlite3";

import { parseVersionTypeSettings, type VersionTypeSettings } from "../policies/explicitFilter.ts";
import { parseSpaceGateSettings, type SpaceGateSettings } from "../spaceGate/settings.ts";

export type CleanVersionAction = "removeFromPlaylists" | "hide" | "flag";

export type CleanVersionSettings = {
  /** What apply does to selected clean copies. */
  action: CleanVersionAction;
  /** Also auto-select medium-confidence matches (high is always selected). */
  includeMedium: boolean;
  /** Pairing: max duration difference between the two copies, in seconds. */
  durationToleranceSec: number;
  /** Read iTunes advisory tags (rtng / ITUNESADVISORY) from candidate files. */
  readFileTags: boolean;
  /** Optional file quarantine move. Off by default; never deletes. */
  fileQuarantine: { enabled: boolean; folder: string };
};

export type BeetsJobSettings = {
  /** Cleanup/enrichment steps turned on for Aurral's Beets runs (plugin names). */
  enabledSteps: string[];
  /** Per-step options written into the overlay (e.g. zero.fields). */
  stepOptions: Record<string, Record<string, unknown>>;
  /** Default Beets query for query jobs (empty = whole library). */
  defaultQuery: string;
};

export const DEFAULT_CLEAN_VERSION_SETTINGS: CleanVersionSettings = {
  action: "removeFromPlaylists",
  includeMedium: false,
  durationToleranceSec: 4,
  readFileTags: true,
  fileQuarantine: { enabled: false, folder: "" },
};

export const DEFAULT_BEETS_JOB_SETTINGS: BeetsJobSettings = {
  enabledSteps: [],
  stepOptions: {},
  defaultQuery: "",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseCleanVersionSettings(value: unknown): CleanVersionSettings {
  const raw = isRecord(value) ? value : {};
  const quarantine = isRecord(raw.fileQuarantine) ? raw.fileQuarantine : {};
  const tolerance = Number(raw.durationToleranceSec);
  const folder = typeof quarantine.folder === "string" ? quarantine.folder.trim() : "";
  return {
    action:
      raw.action === "hide" || raw.action === "flag" || raw.action === "removeFromPlaylists"
        ? raw.action
        : DEFAULT_CLEAN_VERSION_SETTINGS.action,
    includeMedium: raw.includeMedium === true,
    durationToleranceSec:
      Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 30 ? tolerance : 4,
    readFileTags: raw.readFileTags !== false,
    fileQuarantine: {
      enabled: quarantine.enabled === true && folder.startsWith("/"),
      folder: folder.startsWith("/") ? folder : "",
    },
  };
}

const STEP_NAME = /^[a-z][a-z0-9_]{0,40}$/;

export function parseBeetsJobSettings(value: unknown): BeetsJobSettings {
  const raw = isRecord(value) ? value : {};
  const steps = Array.isArray(raw.enabledSteps)
    ? raw.enabledSteps.filter(
        (step): step is string => typeof step === "string" && STEP_NAME.test(step),
      )
    : [];
  const options = isRecord(raw.stepOptions) ? raw.stepOptions : {};
  return {
    enabledSteps: [...new Set(steps)],
    stepOptions: Object.fromEntries(
      Object.entries(options).flatMap(([key, inner]) =>
        STEP_NAME.test(key) && isRecord(inner) ? [[key, inner]] : [],
      ),
    ),
    defaultQuery: typeof raw.defaultQuery === "string" ? raw.defaultQuery.slice(0, 500) : "",
  };
}

type ForkSettings = {
  versionType: VersionTypeSettings;
  cleanVersion: CleanVersionSettings;
  beetsJobs: BeetsJobSettings;
  spaceGate: SpaceGateSettings;
};

const PARSERS: { [K in keyof ForkSettings]: (value: unknown) => ForkSettings[K] } = {
  versionType: parseVersionTypeSettings,
  cleanVersion: parseCleanVersionSettings,
  beetsJobs: parseBeetsJobSettings,
  spaceGate: parseSpaceGateSettings,
};

export type ForkSettingKey = keyof ForkSettings;
export type ForkSettingValue<K extends ForkSettingKey> = ForkSettings[K];

export function readForkSetting<K extends ForkSettingKey>(
  db: Database.Database,
  key: K,
): ForkSettings[K] {
  const row = db
    .prepare<[string], { value_json: string }>("SELECT value_json FROM fork_settings WHERE key = ?")
    .get(key);
  let raw: unknown = null;
  try {
    raw = row ? JSON.parse(row.value_json) : null;
  } catch {
    raw = null;
  }
  return PARSERS[key](raw);
}

export function writeForkSetting<K extends ForkSettingKey>(
  db: Database.Database,
  key: K,
  value: unknown,
): ForkSettings[K] {
  const parsed = PARSERS[key](value);
  db.prepare(
    `INSERT INTO fork_settings (key, value_json, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(parsed));
  return parsed;
}
