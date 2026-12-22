// Generic outside index in fork.db. Any indexer (Beets first) can feed it; each
// entry is marked with its source, same pattern as friendLibraryService.ts.
// Everything takes the fork.db handle explicitly so tests use an in-memory db.
// Never touches aurral.db.

import type Database from "better-sqlite3";
import {
  DEFAULT_BEETS_CONNECTOR_SETTINGS,
  DEFAULT_BEETS_SCHEDULE,
  type BeetsConnectorMode,
  type BeetsConnectorSettings,
  type BeetsItem,
  type BeetsSchedule,
  type PathMapping,
  type SyncPlan,
} from "../beets/index.ts";

export const BEETS_SOURCE_ID = "beets";

export type BeetsSourceSettings = {
  connector: BeetsConnectorSettings;
  /** Explicit Beets library.db path. Empty = from `beet config`, then Beets' default. */
  libraryDbPath: string;
  /** Beets path prefix -> path Aurral sees (e.g. host vs container mounts). */
  pathMappings: PathMapping[];
  schedule: BeetsSchedule;
  /** Apply the nightly preview without waiting for the user. Off by default. */
  autoApply: boolean;
  /**
   * Leave Beets-managed folders out of Aurral's library scans. Off by default:
   * files Aurral stops scanning are marked unavailable in Aurral's library.
   */
  excludeBeetsFolders: boolean;
  /** Folders (as Aurral sees them) Beets manages; empty = Beets' music directory, mapped. */
  beetsFolders: string[];
};

export const DEFAULT_BEETS_SOURCE_SETTINGS: BeetsSourceSettings = {
  connector: DEFAULT_BEETS_CONNECTOR_SETTINGS,
  libraryDbPath: "",
  pathMappings: [],
  schedule: DEFAULT_BEETS_SCHEDULE,
  autoApply: false,
  excludeBeetsFolders: false,
  beetsFolders: [],
};

export type OutsideIndexSource<S> = {
  id: string;
  enabled: boolean;
  autoEnabledAt: number | null;
  settings: S;
  lastSyncedAt: number | null;
};

type SourceRow = {
  id: string;
  enabled: number;
  auto_enabled_at: number | null;
  settings_json: string;
  last_synced_at: number | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseRecord(json: string | null) {
  try {
    const parsed: unknown = json ? JSON.parse(json) : {};
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const str = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);
const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);

function parseSchedule(value: unknown): BeetsSchedule {
  if (!isRecord(value)) return DEFAULT_BEETS_SCHEDULE;
  const hour = (key: string, fallback: number) => {
    const raw = value[key];
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 23
      ? raw
      : fallback;
  };
  if (value.kind === "off") return { kind: "off" };
  if (value.kind === "morningAt") {
    const minute =
      typeof value.minute === "number" && value.minute >= 0 && value.minute < 60 ? value.minute : 0;
    return { kind: "morningAt", hour: hour("hour", 6), minute };
  }
  return { kind: "nightlyWindow", startHour: hour("startHour", 3), endHour: hour("endHour", 5) };
}

function parseMappings(value: unknown): PathMapping[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    isRecord(entry) && typeof entry.from === "string" && typeof entry.to === "string" && entry.from
      ? [{ from: entry.from, to: entry.to }]
      : [],
  );
}

const MODES: readonly BeetsConnectorMode[] = ["auto", "executable", "container", "mountOnly"];
const parseMode = (value: unknown): BeetsConnectorMode =>
  MODES.find((mode) => mode === value) ?? "auto";

/** Settings JSON -> BeetsSourceSettings, filling defaults for anything missing or wrong. */
export function parseBeetsSourceSettings(raw: unknown): BeetsSourceSettings {
  const value = isRecord(raw) ? raw : {};
  const connector = isRecord(value.connector) ? value.connector : {};
  const defaults = DEFAULT_BEETS_CONNECTOR_SETTINGS;
  return {
    connector: {
      mode: parseMode(connector.mode),
      beetPath: str(connector.beetPath, defaults.beetPath),
      venvPath: str(connector.venvPath, defaults.venvPath),
      userConfigPath: str(connector.userConfigPath, defaults.userConfigPath),
      readEffectiveConfig: bool(connector.readEffectiveConfig, defaults.readEffectiveConfig),
      containerRuntime: str(connector.containerRuntime, defaults.containerRuntime) || "podman",
      containerName: str(connector.containerName, defaults.containerName),
      containerPathMappings: parseMappings(connector.containerPathMappings),
      mountConfigDir: str(connector.mountConfigDir, defaults.mountConfigDir),
      probeInstalledPlugins: bool(connector.probeInstalledPlugins, defaults.probeInstalledPlugins),
    },
    libraryDbPath: str(value.libraryDbPath, ""),
    pathMappings: parseMappings(value.pathMappings),
    schedule: parseSchedule(value.schedule),
    autoApply: bool(value.autoApply, false),
    excludeBeetsFolders: bool(value.excludeBeetsFolders, false),
    beetsFolders: Array.isArray(value.beetsFolders)
      ? value.beetsFolders.filter(
          (entry): entry is string => typeof entry === "string" && entry.startsWith("/"),
        )
      : [],
  };
}

export function ensureSource(db: Database.Database, id: string, kind: string, label: string) {
  db.prepare(
    "INSERT INTO fork_outside_index_sources (id, kind, label) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).run(id, kind, label);
}

export function readBeetsSource(db: Database.Database): OutsideIndexSource<BeetsSourceSettings> {
  ensureSource(db, BEETS_SOURCE_ID, "beets", "Beets library");
  const row = db
    .prepare<[string], SourceRow>(
      "SELECT id, enabled, auto_enabled_at, settings_json, last_synced_at FROM fork_outside_index_sources WHERE id = ?",
    )
    .get(BEETS_SOURCE_ID);
  return {
    id: BEETS_SOURCE_ID,
    enabled: row?.enabled === 1,
    autoEnabledAt: row?.auto_enabled_at ?? null,
    settings: parseBeetsSourceSettings(parseRecord(row?.settings_json ?? null)),
    lastSyncedAt: row?.last_synced_at ?? null,
  };
}

export function updateBeetsSource(
  db: Database.Database,
  patch: { enabled?: boolean; settings?: BeetsSourceSettings },
) {
  const current = readBeetsSource(db);
  db.prepare(
    "UPDATE fork_outside_index_sources SET enabled = ?, settings_json = ?, updated_at = unixepoch() WHERE id = ?",
  ).run(
    (patch.enabled ?? current.enabled) ? 1 : 0,
    JSON.stringify(patch.settings ?? current.settings),
    BEETS_SOURCE_ID,
  );
  return readBeetsSource(db);
}

/**
 * Design: "the Beets plugin switches it on". The first time a working `beet` is
 * found, the outside-index connection turns on once (nightly preview only;
 * nothing applies without the user unless autoApply is set). If the user later
 * switches it off, it stays off.
 */
export function autoEnableOnce(db: Database.Database, now = Math.floor(Date.now() / 1000)) {
  const result = db
    .prepare(
      "UPDATE fork_outside_index_sources SET enabled = 1, auto_enabled_at = ?, updated_at = unixepoch() WHERE id = ? AND auto_enabled_at IS NULL",
    )
    .run(now, BEETS_SOURCE_ID);
  return result.changes > 0;
}

type EntryRow = {
  path: string;
  source_item_id: string | null;
  title: string | null;
  artist: string | null;
  artist_credit: string | null;
  album_artist: string | null;
  album: string | null;
  track_number: number | null;
  disc_number: number | null;
  year: number | null;
  duration_ms: number | null;
  recording_mbid: string | null;
  release_mbid: string | null;
  release_track_mbid: string | null;
  release_group_mbid: string | null;
  artist_mbid: string | null;
  album_artist_mbid: string | null;
  data_source: string | null;
  identified: number;
  flex_json: string | null;
  album_json: string | null;
};

function stringRecord(json: string | null): Record<string, string> {
  const record = parseRecord(json);
  return Object.fromEntries(
    Object.entries(record).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : [],
    ),
  );
}

const entryFromRow = (row: EntryRow): BeetsItem => ({
  sourceItemId: row.source_item_id ?? row.path,
  path: row.path,
  title: row.title,
  artist: row.artist,
  artistCredit: row.artist_credit,
  albumArtist: row.album_artist,
  album: row.album,
  trackNumber: row.track_number,
  discNumber: row.disc_number,
  year: row.year,
  durationMs: row.duration_ms,
  recordingMbid: row.recording_mbid,
  releaseMbid: row.release_mbid,
  releaseTrackMbid: row.release_track_mbid,
  releaseGroupMbid: row.release_group_mbid,
  artistMbid: row.artist_mbid,
  albumArtistMbid: row.album_artist_mbid,
  dataSource: row.data_source,
  identified: row.identified === 1,
  flex: stringRecord(row.flex_json),
  albumFields: stringRecord(row.album_json),
});

export function listEntries(db: Database.Database, sourceId: string) {
  return db
    .prepare<[string], EntryRow>("SELECT * FROM fork_outside_index_entries WHERE source_id = ?")
    .all(sourceId)
    .map(entryFromRow);
}

const entryParams = (sourceId: string, item: BeetsItem) => [
  sourceId,
  item.path,
  item.sourceItemId,
  item.title,
  item.artist,
  item.artistCredit,
  item.albumArtist,
  item.album,
  item.trackNumber,
  item.discNumber,
  item.year,
  item.durationMs,
  item.recordingMbid,
  item.releaseMbid,
  item.releaseTrackMbid,
  item.releaseGroupMbid,
  item.artistMbid,
  item.albumArtistMbid,
  item.dataSource,
  item.identified ? 1 : 0,
  JSON.stringify(item.flex),
  JSON.stringify(item.albumFields),
];

/** Apply a previewed plan to fork.db in one transaction. Returns rows touched. */
export function applyPlanToIndex(db: Database.Database, sourceId: string, plan: SyncPlan) {
  const upsert = db.prepare(
    `INSERT INTO fork_outside_index_entries (source_id, path, source_item_id, title, artist, artist_credit,
       album_artist, album, track_number, disc_number, year, duration_ms, recording_mbid, release_mbid,
       release_track_mbid, release_group_mbid, artist_mbid, album_artist_mbid, data_source, identified, flex_json, album_json, synced_at)
     VALUES (${Array(22).fill("?").join(", ")}, unixepoch())
     ON CONFLICT(source_id, path) DO UPDATE SET source_item_id = excluded.source_item_id, title = excluded.title,
       artist = excluded.artist, artist_credit = excluded.artist_credit, album_artist = excluded.album_artist,
       album = excluded.album, track_number = excluded.track_number, disc_number = excluded.disc_number,
       year = excluded.year, duration_ms = excluded.duration_ms, recording_mbid = excluded.recording_mbid,
       release_mbid = excluded.release_mbid, release_track_mbid = excluded.release_track_mbid,
       release_group_mbid = excluded.release_group_mbid, artist_mbid = excluded.artist_mbid,
       album_artist_mbid = excluded.album_artist_mbid, data_source = excluded.data_source,
       identified = excluded.identified, flex_json = excluded.flex_json, album_json = excluded.album_json,
       synced_at = excluded.synced_at`,
  );
  const remove = db.prepare(
    "DELETE FROM fork_outside_index_entries WHERE source_id = ? AND path = ?",
  );
  return db.transaction(() => {
    let touched = 0;
    for (const item of plan.removes) touched += remove.run(sourceId, item.path).changes;
    for (const entry of plan.changes) {
      if (entry.fromPath) remove.run(sourceId, entry.fromPath);
      touched += upsert.run(...entryParams(sourceId, entry.after)).changes;
    }
    for (const item of plan.adds) touched += upsert.run(...entryParams(sourceId, item)).changes;
    db.prepare(
      "UPDATE fork_outside_index_sources SET last_synced_at = unixepoch() WHERE id = ?",
    ).run(sourceId);
    return touched;
  })();
}

export type RunRecord = {
  sourceId: string;
  mode: "preview" | "apply";
  status: "ok" | "failed" | "stale";
  startedAt: number;
  planHash?: string | null;
  readVia?: string | null;
  summary?: unknown;
  sample?: unknown;
  error?: string | null;
};

export function recordRun(db: Database.Database, run: RunRecord) {
  const result = db
    .prepare(
      `INSERT INTO fork_outside_index_runs (source_id, mode, status, started_at, finished_at, plan_hash, read_via, summary_json, sample_json, error)
       VALUES (?, ?, ?, ?, unixepoch(), ?, ?, ?, ?, ?)`,
    )
    .run(
      run.sourceId,
      run.mode,
      run.status,
      run.startedAt,
      run.planHash ?? null,
      run.readVia ?? null,
      run.summary === undefined ? null : JSON.stringify(run.summary),
      run.sample === undefined ? null : JSON.stringify(run.sample),
      run.error ?? null,
    );
  return Number(result.lastInsertRowid);
}

type RunRow = {
  id: number;
  mode: string;
  status: string;
  started_at: number;
  finished_at: number | null;
  plan_hash: string | null;
  read_via: string | null;
  summary_json: string | null;
  sample_json: string | null;
  error: string | null;
};

export function recentRuns(db: Database.Database, sourceId: string, limit = 10) {
  return db
    .prepare<[string, number], RunRow>(
      "SELECT id, mode, status, started_at, finished_at, plan_hash, read_via, summary_json, sample_json, error FROM fork_outside_index_runs WHERE source_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(sourceId, limit)
    .map((row) => ({
      id: row.id,
      mode: row.mode,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      planHash: row.plan_hash,
      readVia: row.read_via,
      summary: parseRecord(row.summary_json),
      sample: parseRecord(row.sample_json),
      error: row.error,
    }));
}

/**
 * True when an enabled outside index (Beets) identified this file or recording.
 * The fork's provider cascade and cleanup skip such tracks (Beets is the authority).
 */
export function isIdentifiedByOutsideIndex(
  db: Database.Database,
  { path, recordingMbid }: { path?: string | null; recordingMbid?: string | null },
) {
  const row = db
    .prepare<[string | null, string | null], { found: number }>(
      `SELECT 1 AS found FROM fork_outside_index_entries e
       JOIN fork_outside_index_sources s ON s.id = e.source_id AND s.enabled = 1
       WHERE e.identified = 1 AND (e.path = ? OR (e.recording_mbid IS NOT NULL AND e.recording_mbid = ?))
       LIMIT 1`,
    )
    .get(path ?? null, recordingMbid ?? null);
  return row !== undefined;
}

/** Split tracks into ones the provider cascade should still look up and ones Beets already identified. */
export function partitionByOutsideIdentification<
  T extends { path?: string | null; recordingMbid?: string | null },
>(db: Database.Database, tracks: readonly T[]) {
  const pending: T[] = [];
  const identified: T[] = [];
  for (const track of tracks)
    (isIdentifiedByOutsideIndex(db, track) ? identified : pending).push(track);
  return { pending, identified };
}
