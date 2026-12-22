// ID correction: push the IDs Beets identified into Aurral's own library tables
// (aurral.db library_tracks / library_albums / library_artists).
//
// Flow: preview (plan + hash, nothing written) -> the user approves that exact
// preview -> apply (re-plan, refuse if the hash moved, guarded row updates in
// one aurral.db transaction, before/after saved in fork.db) -> revert.
//
// Matching: Beets entry path == library_media_files.path (paths already mapped
// to what Aurral sees by the outside-index sync). Identity keys follow
// upstream's scheme (services/libraryStore/core.ts buildIdentityKey:
// "recording:<mbid>", "release-group:<mbid>", "mbid:<artist mbid>") so a later
// scan lands on the same rows; when another row already holds the new key the
// change is reported as a conflict and skipped (no silent merges).
//
// After apply, fork_identity_overrides tells library scans to keep Beets' IDs
// for those files (see scanHooks.ts). Revert removes them again.

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { applyItems, revertItems, type ColumnValues } from "../changes/rowOps.ts";
import {
  createChangeRun,
  loadChangeItems,
  logger,
  requireApprovablePreview,
  requireRevertable,
  saveChangeItems,
  setRunStatus,
  type ChangeItem,
} from "../changes/runStore.ts";

export const VARIOUS_ARTISTS_MBID = "89ad4ac3-39f7-470e-963a-56509c546377";
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Same shape as upstream buildIdentityKey(prefix, value). */
export const identityKey = (prefix: string, value: string) => `${prefix}:${value.trim()}`;

export type IdCorrectionOptions = {
  /** Replace an MBID Aurral already has when Beets says otherwise (default) or only fill blanks. */
  overwrite: boolean;
  /** Also correct albums and artists (tracks always). */
  albums: boolean;
  artists: boolean;
};

export const DEFAULT_ID_CORRECTION_OPTIONS: IdCorrectionOptions = {
  overwrite: true,
  albums: true,
  artists: true,
};

export function parseIdCorrectionOptions(value: unknown): IdCorrectionOptions {
  const raw = typeof value === "object" && value !== null ? value : {};
  const flag = (key: keyof IdCorrectionOptions) =>
    key in raw ? Reflect.get(raw, key) !== false : DEFAULT_ID_CORRECTION_OPTIONS[key];
  return { overwrite: flag("overwrite"), albums: flag("albums"), artists: flag("artists") };
}

type Entry = {
  path: string;
  recording_mbid: string | null;
  release_mbid: string | null;
  release_group_mbid: string | null;
  release_track_mbid: string | null;
  artist_mbid: string | null;
  album_artist_mbid: string | null;
};

type MediaRow = { path: string; track_id: number; album_id: number | null };
type TrackRow = {
  id: number;
  identity_key: string;
  mbid: string | null;
  artist_mbid: string | null;
  title: string;
};
type AlbumRow = {
  id: number;
  identity_key: string;
  mbid: string | null;
  release_group_mbid: string | null;
  artist_id: number | null;
  title: string;
};
type ArtistRow = { id: number; identity_key: string; mbid: string | null; name: string };

export type Conflict = { target: string; id: number; reason: string };

export type IdCorrectionPlan = {
  items: ChangeItem[];
  overrides: { path: string; ids: Record<string, string | null> }[];
  conflicts: Conflict[];
  summary: {
    entries: number;
    matchedFiles: number;
    unmatchedEntries: number;
    tracks: number;
    albums: number;
    artists: number;
    conflicts: number;
    unchanged: number;
  };
  hash: string;
};

const valid = (value: string | null | undefined) =>
  value && MBID.test(value.toLowerCase()) ? value.toLowerCase() : null;

function identifiedEntries(forkDb: Database.Database) {
  return forkDb
    .prepare<[], Entry>(
      `SELECT e.path, e.recording_mbid, e.release_mbid, e.release_group_mbid, e.release_track_mbid,
              e.artist_mbid, e.album_artist_mbid
       FROM fork_outside_index_entries e
       JOIN fork_outside_index_sources s ON s.id = e.source_id AND s.enabled = 1
       WHERE e.identified = 1
       ORDER BY e.path`,
    )
    .all();
}

function mediaByPath(aurralDb: Database.Database, paths: string[]) {
  const map = new Map<string, MediaRow[]>();
  const statement = aurralDb.prepare<[string], MediaRow>(
    `SELECT path, track_id, album_id FROM library_media_files
     WHERE path IN (SELECT value FROM json_each(?)) ORDER BY id`,
  );
  for (let index = 0; index < paths.length; index += 500) {
    for (const row of statement.all(JSON.stringify(paths.slice(index, index + 500)))) {
      map.set(row.path, [...(map.get(row.path) ?? []), row]);
    }
  }
  return map;
}

function want(current: string | null, next: string | null, overwrite: boolean) {
  if (!next || current === next) return false;
  return overwrite || !current;
}

type Ctx = {
  aurralDb: Database.Database;
  options: IdCorrectionOptions;
  items: ChangeItem[];
  conflicts: Conflict[];
  keysTaken: Map<string, Set<string>>;
};

/** True when another row (not `id`) already holds `key` in `table`, counting this plan's own changes. */
function keyHeld(ctx: Ctx, table: string, key: string, id: number) {
  const planned = ctx.keysTaken.get(table) ?? new Set<string>();
  if (planned.has(key)) return true;
  const row = ctx.aurralDb
    .prepare<[string, number], { id: number }>(
      `SELECT id FROM ${table} WHERE identity_key = ? AND id != ?`,
    )
    .get(key, id);
  return row !== undefined;
}

function claimKey(ctx: Ctx, table: string, key: string) {
  const set = ctx.keysTaken.get(table) ?? new Set<string>();
  set.add(key);
  ctx.keysTaken.set(table, set);
}

/** Queue an update; the identity key follows the MBID unless another row holds it. */
function queue(
  ctx: Ctx,
  table: string,
  row: { id: number; identity_key: string } & Record<string, unknown>,
  changes: Record<string, string>,
  key: string | null,
) {
  const after: ColumnValues = { ...changes };
  if (key && key !== row.identity_key) {
    if (keyHeld(ctx, table, key, row.id)) {
      ctx.conflicts.push({ target: table, id: row.id, reason: `another row already has ${key}` });
      return false;
    }
    after.identity_key = key;
    claimKey(ctx, table, key);
  }
  const before: ColumnValues = Object.fromEntries(
    Object.keys(after).map((column) => {
      const value = row[column];
      return [column, typeof value === "string" || typeof value === "number" ? value : null];
    }),
  );
  ctx.items.push({ target: table, targetId: String(row.id), action: "update", before, after });
  return true;
}

function planTracks(ctx: Ctx, byTrack: Map<number, Entry[]>) {
  let count = 0;
  const statement = ctx.aurralDb.prepare<[number], TrackRow>(
    "SELECT id, identity_key, mbid, artist_mbid, title FROM library_tracks WHERE id = ?",
  );
  for (const [trackId, entries] of byTrack) {
    const recordings = new Set(entries.map((entry) => valid(entry.recording_mbid)).filter(Boolean));
    const track = statement.get(trackId);
    if (!track) continue;
    if (recordings.size > 1) {
      ctx.conflicts.push({
        target: "library_tracks",
        id: trackId,
        reason: "files of this track disagree in Beets",
      });
      continue;
    }
    const changes = changesFor(
      [
        ["mbid", track.mbid, [...recordings][0] ?? null],
        ["artist_mbid", track.artist_mbid, valid(entries[0]?.artist_mbid)],
      ],
      ctx.options.overwrite,
    );
    if (!changes) continue;
    const key = changes.mbid ? identityKey("recording", changes.mbid) : null;
    if (queue(ctx, "library_tracks", track, changes, key)) count += 1;
  }
  return count;
}

/** The one value all entries agree on; null when none; undefined when they disagree. */
function single(values: (string | null)[]) {
  const set = new Set(values.filter((value): value is string => Boolean(value)));
  if (set.size > 1) return undefined;
  return [...set][0] ?? null;
}

/** Columns whose Beets value should be written, or null when nothing changes. */
function changesFor(
  pairs: [column: string, current: string | null, next: string | null][],
  overwrite: boolean,
) {
  const changes: Record<string, string> = {};
  for (const [column, current, next] of pairs) {
    if (next && want(current, next, overwrite)) changes[column] = next;
  }
  return Object.keys(changes).length ? changes : null;
}

function planAlbums(ctx: Ctx, byAlbum: Map<number, Entry[]>, byArtist: Map<number, Entry[]>) {
  let count = 0;
  const statement = ctx.aurralDb.prepare<[number], AlbumRow>(
    "SELECT id, identity_key, mbid, release_group_mbid, artist_id, title FROM library_albums WHERE id = ?",
  );
  for (const [albumId, entries] of byAlbum) {
    const album = statement.get(albumId);
    if (!album) continue;
    const release = single(entries.map((entry) => valid(entry.release_mbid)));
    const group = single(entries.map((entry) => valid(entry.release_group_mbid)));
    if (release === undefined || group === undefined) {
      ctx.conflicts.push({
        target: "library_albums",
        id: albumId,
        reason: "tracks of this album point at different Beets releases",
      });
      continue;
    }
    if (album.artist_id !== null)
      byArtist.set(album.artist_id, [...(byArtist.get(album.artist_id) ?? []), ...entries]);
    const changes = changesFor(
      [
        ["mbid", album.mbid, release],
        ["release_group_mbid", album.release_group_mbid, group],
      ],
      ctx.options.overwrite,
    );
    if (!changes) continue;
    const key = changes.release_group_mbid
      ? identityKey("release-group", changes.release_group_mbid)
      : null;
    if (queue(ctx, "library_albums", album, changes, key)) count += 1;
  }
  return count;
}

function planArtists(ctx: Ctx, byArtist: Map<number, Entry[]>) {
  let count = 0;
  const statement = ctx.aurralDb.prepare<[number], ArtistRow>(
    "SELECT id, identity_key, mbid, name FROM library_artists WHERE id = ?",
  );
  for (const [artistId, entries] of byArtist) {
    const artist = statement.get(artistId);
    if (!artist) continue;
    const mbid = single(entries.map((entry) => valid(entry.album_artist_mbid)));
    if (mbid === undefined) {
      ctx.conflicts.push({
        target: "library_artists",
        id: artistId,
        reason: "albums of this artist point at different Beets artists",
      });
      continue;
    }
    if (!mbid || mbid === VARIOUS_ARTISTS_MBID || !want(artist.mbid, mbid, ctx.options.overwrite))
      continue;
    if (queue(ctx, "library_artists", artist, { mbid }, identityKey("mbid", mbid))) count += 1;
  }
  return count;
}

function hashItems(items: readonly ChangeItem[], overrides: IdCorrectionPlan["overrides"]) {
  const hash = createHash("sha256");
  for (const item of items) hash.update(`${JSON.stringify(item)}\n`);
  for (const override of overrides) hash.update(`@${JSON.stringify(override)}\n`);
  return hash.digest("hex");
}

/** Build the plan. Reads fork.db and aurral.db; writes nothing. */
export function planIdCorrection(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  options: IdCorrectionOptions = DEFAULT_ID_CORRECTION_OPTIONS,
): IdCorrectionPlan {
  const entries = identifiedEntries(forkDb);
  const media = mediaByPath(
    aurralDb,
    entries.map((entry) => entry.path),
  );
  const byTrack = new Map<number, Entry[]>();
  const byAlbum = new Map<number, Entry[]>();
  const overrides: IdCorrectionPlan["overrides"] = [];
  let matchedFiles = 0;
  for (const entry of entries) {
    const rows = media.get(entry.path) ?? [];
    if (rows.length === 0) continue;
    matchedFiles += 1;
    overrides.push({
      path: entry.path,
      ids: {
        recordingMbid: valid(entry.recording_mbid),
        releaseMbid: valid(entry.release_mbid),
        releaseGroupMbid: valid(entry.release_group_mbid),
        releaseTrackMbid: valid(entry.release_track_mbid),
        artistMbid: valid(entry.artist_mbid),
        albumArtistMbid: valid(entry.album_artist_mbid),
      },
    });
    for (const row of rows) {
      byTrack.set(row.track_id, [...(byTrack.get(row.track_id) ?? []), entry]);
      if (row.album_id !== null)
        byAlbum.set(row.album_id, [...(byAlbum.get(row.album_id) ?? []), entry]);
    }
  }
  const ctx: Ctx = { aurralDb, options, items: [], conflicts: [], keysTaken: new Map() };
  const tracks = planTracks(ctx, byTrack);
  const byArtist = new Map<number, Entry[]>();
  const albums = options.albums ? planAlbums(ctx, byAlbum, byArtist) : 0;
  const artists = options.artists && options.albums ? planArtists(ctx, byArtist) : 0;
  return {
    items: ctx.items,
    overrides,
    conflicts: ctx.conflicts,
    summary: {
      entries: entries.length,
      matchedFiles,
      unmatchedEntries: entries.length - matchedFiles,
      tracks,
      albums,
      artists,
      conflicts: ctx.conflicts.length,
      unchanged: byTrack.size - tracks,
    },
    hash: hashItems(ctx.items, overrides),
  };
}

const SAMPLE = 50;

/** Preview: plan + record a run the user can approve. */
export function previewIdCorrection(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  options: IdCorrectionOptions = DEFAULT_ID_CORRECTION_OPTIONS,
) {
  const plan = planIdCorrection(forkDb, aurralDb, options);
  const runId = createChangeRun(forkDb, "idCorrection", {
    planHash: plan.hash,
    options,
    summary: plan.summary,
    sample: { items: plan.items.slice(0, SAMPLE), conflicts: plan.conflicts.slice(0, SAMPLE) },
  });
  return {
    runId,
    hash: plan.hash,
    summary: plan.summary,
    items: plan.items.slice(0, SAMPLE),
    conflicts: plan.conflicts.slice(0, SAMPLE),
  };
}

export type AfterApply = (touched: {
  tracks: number[];
  albums: number[];
  artists: number[];
}) => void;

function touchedIds(items: readonly ChangeItem[]) {
  const ids = (target: string) =>
    items.filter((item) => item.target === target).map((item) => Number(item.targetId));
  return {
    tracks: ids("library_tracks"),
    albums: ids("library_albums"),
    artists: ids("library_artists"),
  };
}

/** Apply exactly the approved preview. */
export function applyIdCorrection(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  approval: { runId: number; hash: string },
  afterApply: AfterApply = () => {},
) {
  const run = requireApprovablePreview(forkDb, "idCorrection", approval.runId, approval.hash);
  const options = parseIdCorrectionOptions(run.options);
  const log = logger();
  const plan = planIdCorrection(forkDb, aurralDb, options);
  if (plan.hash !== run.planHash) {
    log.add("Library or Beets data changed since the preview; nothing applied.");
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  try {
    applyItems(aurralDb, plan.items);
  } catch (error) {
    log.add(error instanceof Error ? error.message : String(error));
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  forkDb.transaction(() => {
    saveChangeItems(forkDb, run.id, plan.items);
    const upsert = forkDb.prepare(
      `INSERT INTO fork_identity_overrides (path, run_id, ids_json) VALUES (?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET run_id = excluded.run_id, ids_json = excluded.ids_json`,
    );
    for (const override of plan.overrides)
      upsert.run(override.path, run.id, JSON.stringify(override.ids));
    log.add(
      `Updated ${plan.summary.tracks} tracks, ${plan.summary.albums} albums, ${plan.summary.artists} artists.`,
    );
    if (plan.conflicts.length) log.add(`Skipped ${plan.conflicts.length} conflicts (see preview).`);
    log.add(`Scans now keep Beets' IDs for ${plan.overrides.length} files.`);
    setRunStatus(forkDb, run.id, "applied", { log: log.entries });
  })();
  afterApply(touchedIds(plan.items));
  return { status: "applied" as const, runId: run.id, summary: plan.summary, log: log.entries };
}

/** Put every row back (unless changed since) and drop the scan overrides. */
export function revertIdCorrection(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  runId: number,
  afterApply: AfterApply = () => {},
) {
  const run = requireRevertable(forkDb, "idCorrection", runId);
  const items = loadChangeItems(forkDb, run.id);
  const result = revertItems(aurralDb, items);
  const log = logger();
  log.add(`Restored ${result.restored} rows.`);
  result.skipped.forEach((message) => log.add(message));
  forkDb.transaction(() => {
    forkDb.prepare("DELETE FROM fork_identity_overrides WHERE run_id = ?").run(run.id);
    setRunStatus(forkDb, run.id, "reverted", { log: [...run.log, ...log.entries] });
  })();
  afterApply(touchedIds(items));
  return { status: "reverted" as const, runId: run.id, ...result };
}
