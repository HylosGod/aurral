// Clean-version stripping: gather tracks from aurral.db (+ Beets flexible
// attributes, provider explicit flags and, optionally, file tags), detect
// clean copies (cleanVersion.ts), record a preview, apply exactly the approved
// preview, and revert.
//
// Actions (never deletes a file):
//  - removeFromPlaylists: take the track out of current playlists/flows and
//    keep it out of future ones (fork_clean_quarantine mode 'hidden', honored
//    by the playlist save wiring point and "Clean up Library").
//  - hide: the same, and unmonitor the track so Aurral doesn't fetch it again.
//  - flag: mark only (mode 'flag'); nothing else changes.
//  - optional file quarantine move (opt-in in settings AND per apply): move the
//    files into the configured quarantine folder (excluded from scans).

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  applyItems,
  guardedUpdate,
  readRows,
  revertItems,
  rowTargetId,
} from "../changes/rowOps.ts";
import {
  ChangeRunError,
  createChangeRun,
  loadChangeItems,
  logger,
  requireApprovablePreview,
  requireRevertable,
  saveChangeItems,
  setRunStatus,
  type ChangeItem,
} from "../changes/runStore.ts";
import { readForkSetting, type CleanVersionAction } from "../db/forkSettings.ts";
import {
  detectCleanVersions,
  explicitValueFrom,
  normalizeArtist,
  normalizeVersionTitle,
  type ExplicitFlag,
  type VersionCandidate,
  type VersionTrack,
} from "./cleanVersion.ts";
import {
  moveIntoQuarantine,
  restoreFromQuarantine,
  type QuarantineMove,
} from "./cleanVersionPurge.ts";
import { effectiveVersionType } from "./explicitFilter.ts";

export type CleanVersionRequest = {
  action: CleanVersionAction;
  includeMedium: boolean;
  /** Track ids the user added to / removed from the auto selection. */
  include: number[];
  exclude: number[];
  /** Move files into the quarantine folder (needs fileQuarantine enabled in settings). */
  moveFiles: boolean;
};

/** Reads advisory tags from a file: "1"/"4" explicit, "2" clean, null unknown. */
export type AdvisoryReader = (filePath: string) => Promise<string | null>;

const ADVISORY_IDS = new Set([
  "rtng",
  "itunesadvisory",
  "txxx:itunesadvisory",
  "----:com.apple.itunes:itunesadvisory",
]);

/** Default reader: music-metadata native tags (read-only). */
export const musicMetadataAdvisory: AdvisoryReader = async (filePath) => {
  const { parseFile } = await import("../../services/musicMetadata.ts");
  const metadata = await parseFile(filePath, { skipCovers: true, duration: false });
  for (const tags of Object.values(metadata.native)) {
    for (const tag of tags) {
      if (!ADVISORY_IDS.has(tag.id.toLowerCase())) continue;
      const value: unknown = tag.value;
      if (typeof value === "number" || typeof value === "string") return String(value);
    }
  }
  return null;
};

const EXPLICIT_CODES: Record<number, "explicit" | "clean"> = { 1: "explicit", 2: "clean" };

type TrackRow = {
  id: number;
  title: string;
  artist_name: string | null;
  artist_mbid: string | null;
  metadata_json: string | null;
  path: string | null;
  duration_ms: number | null;
  album: string | null;
  album_metadata_json: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(json: string | null): Record<string, unknown> {
  try {
    const value: unknown = json ? JSON.parse(json) : {};
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

/** Disambiguation/version strings Aurral already stores in metadata_json. */
function versionFieldsFrom(metadata: Record<string, unknown>) {
  const tags = isRecord(metadata.tags) ? metadata.tags : {};
  return [
    ...strings(metadata.disambiguation),
    ...strings(metadata.version),
    ...strings(tags.subtitle),
    ...strings(tags.version),
  ];
}

function libraryTracks(aurralDb: Database.Database) {
  return aurralDb
    .prepare<[], TrackRow>(
      `SELECT t.id, t.title, t.artist_name, t.artist_mbid, t.metadata_json,
         media.path, media.duration_ms, album.title AS album, album.metadata_json AS album_metadata_json
       FROM library_tracks t
       JOIN library_media_files media ON media.id = (
         SELECT m.id FROM library_media_files m WHERE m.track_id = t.id AND m.available = 1 ORDER BY m.id LIMIT 1)
       LEFT JOIN library_albums album ON album.id = media.album_id
       ORDER BY t.id`,
    )
    .all();
}

type Extras = { versionFields: string[]; flags: ExplicitFlag[] };

function beetsExtras(forkDb: Database.Database) {
  const map = new Map<string, Extras>();
  const rows = forkDb
    .prepare<[], { path: string; flex_json: string; album_json: string }>(
      "SELECT path, flex_json, album_json FROM fork_outside_index_entries",
    )
    .all();
  for (const row of rows) {
    const entries = [
      ...Object.entries(parseJson(row.flex_json)),
      ...Object.entries(parseJson(row.album_json)),
    ];
    const extras: Extras = { versionFields: [], flags: [] };
    for (const [key, value] of entries) {
      if (typeof value !== "string") continue;
      if (/disambig/i.test(key)) extras.versionFields.push(value);
      if (/explicit|advisory|rtng/i.test(key)) {
        const flag = explicitValueFrom(`Beets ${key}`, value);
        if (flag) extras.flags.push(flag);
      }
    }
    if (extras.versionFields.length || extras.flags.length) map.set(row.path, extras);
  }
  return map;
}

/** Provider explicit flags the fork stored (fork_tracks.explicit: 1 explicit, 0 not, 2 clean/edited). */
function providerFlags(forkDb: Database.Database) {
  const map = new Map<string, ExplicitFlag[]>();
  const rows = forkDb
    .prepare<[], { title: string; artist: string; explicit: number; provider: string | null }>(
      `SELECT t.title, ar.name AS artist, t.explicit,
         (SELECT provider_id FROM fork_source_refs r WHERE r.entity_kind = 'track' AND r.entity_fork_id = t.fork_id LIMIT 1) AS provider
       FROM fork_tracks t JOIN fork_albums al ON al.fork_id = t.album_fork_id
       JOIN fork_artists ar ON ar.fork_id = al.artist_fork_id
       WHERE t.explicit IS NOT NULL`,
    )
    .all();
  for (const row of rows) {
    const key = `${normalizeArtist(row.artist)}\u0000${normalizeVersionTitle(row.title)}`;
    const value = EXPLICIT_CODES[row.explicit] ?? "notExplicit";
    map.set(key, [...(map.get(key) ?? []), { source: row.provider ?? "provider", value }]);
  }
  return map;
}

const groupKey = (title: string, artist: string | null) =>
  `${normalizeArtist(artist)}\u0000${normalizeVersionTitle(title)}`;

async function addFileFlags(tracks: VersionTrack[], reader: AdvisoryReader, limit: number) {
  const sizes = new Map<string, number>();
  for (const track of tracks)
    sizes.set(
      groupKey(track.title, track.artist),
      (sizes.get(groupKey(track.title, track.artist)) ?? 0) + 1,
    );
  let read = 0;
  for (const track of tracks) {
    if (!track.path || (sizes.get(groupKey(track.title, track.artist)) ?? 0) < 2 || read >= limit)
      continue;
    read += 1;
    const value = await reader(track.path).catch(() => null);
    const flag = explicitValueFrom("file advisory tag", value);
    if (flag) track.flags.push(flag);
  }
  return read;
}

/** Everything detection needs, read-only. */
export async function gatherVersionTracks(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  {
    readFileTags,
    reader = musicMetadataAdvisory,
    fileTagLimit = 3000,
  }: { readFileTags: boolean; reader?: AdvisoryReader; fileTagLimit?: number },
) {
  const versionSettings = readForkSetting(forkDb, "versionType");
  const beets = beetsExtras(forkDb);
  const providers = providerFlags(forkDb);
  const held = new Set(
    forkDb
      .prepare<[], { track_id: number }>("SELECT track_id FROM fork_clean_quarantine")
      .all()
      .map((row) => row.track_id),
  );
  const tracks: VersionTrack[] = libraryTracks(aurralDb)
    .filter((row) => !held.has(row.id))
    .map((row) => {
      const extras = row.path ? beets.get(row.path) : undefined;
      const metadata = parseJson(row.metadata_json);
      const albumMetadata = parseJson(row.album_metadata_json);
      const genres = strings(isRecord(metadata.tags) ? metadata.tags.genre : null);
      return {
        id: row.id,
        title: row.title,
        artist: row.artist_name,
        album: row.album,
        durationMs: row.duration_ms,
        path: row.path,
        versionFields: [
          ...versionFieldsFrom(metadata),
          ...versionFieldsFrom(albumMetadata),
          ...(extras?.versionFields ?? []),
        ],
        flags: [
          ...(extras?.flags ?? []),
          ...(providers.get(groupKey(row.title, row.artist_name)) ?? []),
        ],
        versionType: effectiveVersionType(versionSettings, {
          artistKeys: [row.artist_mbid, row.artist_name],
          genres,
        }),
      };
    });
  const filesRead = readFileTags ? await addFileFlags(tracks, reader, fileTagLimit) : 0;
  return { tracks, filesRead };
}

type Snapshot = { trackId: number; title: string; path: string | null };

function selection(candidates: readonly VersionCandidate[], request: CleanVersionRequest) {
  const include = new Set(request.include);
  const exclude = new Set(request.exclude);
  return candidates
    .filter((candidate) => {
      if (exclude.has(candidate.trackId)) return false;
      if (include.has(candidate.trackId)) return true;
      return (
        candidate.autoSelect ||
        (request.includeMedium && candidate.confidence === "medium" && !candidate.review)
      );
    })
    .map((candidate) => candidate.trackId);
}

function snapshots(aurralDb: Database.Database, ids: readonly number[]): Snapshot[] {
  const statement = aurralDb.prepare<[number], { title: string; path: string | null }>(
    `SELECT t.title, (SELECT m.path FROM library_media_files m WHERE m.track_id = t.id AND m.available = 1 ORDER BY m.id LIMIT 1) AS path
     FROM library_tracks t WHERE t.id = ?`,
  );
  return [...ids]
    .sort((a, b) => a - b)
    .map((trackId) => {
      const row = statement.get(trackId);
      return { trackId, title: row?.title ?? "", path: row?.path ?? null };
    });
}

function hashSelection(request: CleanVersionRequest, selected: Snapshot[]) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify({ action: request.action, moveFiles: request.moveFiles }));
  for (const snapshot of selected) hash.update(`${JSON.stringify(snapshot)}\n`);
  return hash.digest("hex");
}

export async function previewCleanVersions(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  request: CleanVersionRequest,
  options: { reader?: AdvisoryReader } = {},
) {
  const settings = readForkSetting(forkDb, "cleanVersion");
  if (request.moveFiles && !settings.fileQuarantine.enabled)
    throw new ChangeRunError("Turn on the file quarantine and pick its folder in settings first.");
  const { tracks, filesRead } = await gatherVersionTracks(forkDb, aurralDb, {
    readFileTags: settings.readFileTags,
    reader: options.reader,
  });
  const candidates = detectCleanVersions(tracks, {
    durationToleranceMs: settings.durationToleranceSec * 1000,
    includeMedium: request.includeMedium,
  });
  const selected = snapshots(aurralDb, selection(candidates, request));
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const rows = candidates.map((candidate) => ({
    ...candidate,
    title: byId.get(candidate.trackId)?.title ?? "",
    artist: byId.get(candidate.trackId)?.artist ?? null,
    path: byId.get(candidate.trackId)?.path ?? null,
    selected: selected.some((entry) => entry.trackId === candidate.trackId),
  }));
  const summary = {
    scanned: tracks.length,
    filesRead,
    candidates: candidates.length,
    high: candidates.filter((c) => c.confidence === "high").length,
    medium: candidates.filter((c) => c.confidence === "medium").length,
    low: candidates.filter((c) => c.confidence === "low").length,
    review: candidates.filter((c) => c.review).length,
    selected: selected.length,
  };
  const hash = hashSelection(request, selected);
  const runId = createChangeRun(forkDb, "cleanVersion", {
    planHash: hash,
    options: { ...request, selected },
    summary,
    sample: rows.slice(0, 500),
  });
  return { runId, hash, summary, candidates: rows.slice(0, 500) };
}

function parseRequest(value: unknown): CleanVersionRequest & { selected: Snapshot[] } {
  const raw = isRecord(value) ? value : {};
  const numbers = (entry: unknown) =>
    Array.isArray(entry) ? entry.filter((id): id is number => Number.isInteger(id)) : [];
  const selected = Array.isArray(raw.selected)
    ? raw.selected.flatMap((entry: unknown) =>
        isRecord(entry) && Number.isInteger(entry.trackId)
          ? [
              {
                trackId: Number(entry.trackId),
                title: String(entry.title ?? ""),
                path: typeof entry.path === "string" ? entry.path : null,
              },
            ]
          : [],
      )
    : [];
  const action =
    raw.action === "hide" || raw.action === "flag" ? raw.action : "removeFromPlaylists";
  return {
    action,
    includeMedium: raw.includeMedium === true,
    include: numbers(raw.include),
    exclude: numbers(raw.exclude),
    moveFiles: raw.moveFiles === true,
    selected,
  };
}

function rowItems(
  aurralDb: Database.Database,
  trackIds: readonly number[],
  action: CleanVersionAction,
) {
  const items: ChangeItem[] = [];
  if (action === "flag") return items;
  for (const trackId of trackIds) {
    for (const row of readRows(aurralDb, "playlist_tracks", "library_track_id = ?", [trackId])) {
      items.push({
        target: "playlist_tracks",
        targetId: rowTargetId("playlist_tracks", row),
        action: "deleteRow",
        before: row,
        after: null,
      });
    }
    if (action === "hide") {
      const monitored = aurralDb
        .prepare<[number], { monitored: number }>(
          "SELECT monitored FROM library_tracks WHERE id = ?",
        )
        .get(trackId);
      if (monitored && monitored.monitored !== 0)
        items.push({
          target: "library_tracks",
          targetId: String(trackId),
          action: "update",
          before: { monitored: monitored.monitored },
          after: { monitored: 0 },
        });
    }
  }
  return items;
}

function moveFiles(
  aurralDb: Database.Database,
  trackIds: readonly number[],
  folder: string,
  libraryRoot: string | null,
  log: ReturnType<typeof logger>,
) {
  const moves: (QuarantineMove & { mediaId: number; trackId: number })[] = [];
  const statement = aurralDb.prepare<[number], { id: number; path: string }>(
    "SELECT id, path FROM library_media_files WHERE track_id = ? AND available = 1 ORDER BY id",
  );
  for (const trackId of trackIds) {
    for (const media of statement.all(trackId)) {
      try {
        const move = moveIntoQuarantine(folder, media.path, libraryRoot);
        if (
          !guardedUpdate(
            aurralDb,
            "library_media_files",
            String(media.id),
            { path: media.path },
            { path: move.to },
          )
        ) {
          restoreFromQuarantine(folder, move);
          log.add(`Skipped ${media.path}: its library row changed.`);
          continue;
        }
        moves.push({ ...move, mediaId: media.id, trackId });
      } catch (error) {
        log.add(`Skipped ${media.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return moves;
}

export function applyCleanVersions(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  approval: { runId: number; hash: string },
  { libraryRoot = null }: { libraryRoot?: string | null } = {},
) {
  const run = requireApprovablePreview(forkDb, "cleanVersion", approval.runId, approval.hash);
  const request = parseRequest(run.options);
  const log = logger();
  const ids = request.selected.map((entry) => entry.trackId);
  const current = snapshots(aurralDb, ids);
  if (hashSelection(request, current) !== run.planHash) {
    log.add("Selected tracks changed since the preview; nothing applied.");
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  const settings = readForkSetting(forkDb, "cleanVersion");
  const items = rowItems(aurralDb, ids, request.action);
  try {
    applyItems(aurralDb, items);
  } catch (error) {
    // applyItems is one transaction: a changed row rolls everything back.
    log.add(error instanceof Error ? error.message : String(error));
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  const moves =
    request.moveFiles && settings.fileQuarantine.enabled
      ? moveFiles(aurralDb, ids, settings.fileQuarantine.folder, libraryRoot, log)
      : [];
  const moveItems: ChangeItem[] = moves.map((move) => ({
    target: "file",
    targetId: String(move.mediaId),
    action: "moveFile",
    before: { path: move.from },
    after: { path: move.to, folder: settings.fileQuarantine.folder },
  }));
  const mode = request.action === "flag" ? "flag" : "hidden";
  const byTrack = new Map(request.selected.map((entry) => [entry.trackId, entry]));
  forkDb.transaction(() => {
    saveChangeItems(forkDb, run.id, [...items, ...moveItems]);
    const insert = forkDb.prepare(
      `INSERT INTO fork_clean_quarantine (track_id, path, run_id, mode, reasons_json, confidence, file_moved_to,
         replacement_status, replacement_detail, replacement_track_id, replacement_job_id, replacement_baseline, attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, 0, unixepoch())
       ON CONFLICT(track_id) DO UPDATE SET path = excluded.path, run_id = excluded.run_id, mode = excluded.mode,
         reasons_json = excluded.reasons_json, confidence = excluded.confidence, file_moved_to = excluded.file_moved_to,
         replacement_status = 'pending', replacement_detail = NULL, replacement_track_id = NULL,
         replacement_job_id = NULL, replacement_baseline = NULL, attempts = 0, updated_at = unixepoch()`,
    );
    const sample = Array.isArray(run.sample) ? run.sample : [];
    for (const trackId of ids) {
      const candidate: unknown = sample.find(
        (entry: unknown) => isRecord(entry) && entry.trackId === trackId,
      );
      const reasons =
        isRecord(candidate) && Array.isArray(candidate.reasons) ? candidate.reasons : [];
      const confidence =
        isRecord(candidate) && typeof candidate.confidence === "string"
          ? candidate.confidence
          : "manual";
      const moved = moves.filter((move) => move.trackId === trackId).map((move) => move.to);
      insert.run(
        trackId,
        byTrack.get(trackId)?.path ?? null,
        run.id,
        mode,
        JSON.stringify(reasons),
        confidence,
        moved.length ? JSON.stringify(moved) : null,
      );
    }
    log.add(
      `${ids.length} tracks ${mode === "hidden" ? "held back" : "flagged"}; removed ${items.filter((item) => item.action === "deleteRow").length} playlist entries; unmonitored ${items.filter((item) => item.action === "update").length}; moved ${moves.length} files.`,
    );
    setRunStatus(forkDb, run.id, "applied", { log: log.entries });
  })();
  return { status: "applied" as const, runId: run.id, log: log.entries };
}

const isMoveAfter = (value: unknown): value is { path: string; folder: string } =>
  isRecord(value) && typeof value.path === "string" && typeof value.folder === "string";
const isMoveBefore = (value: unknown): value is { path: string } =>
  isRecord(value) && typeof value.path === "string";

export function revertCleanVersions(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  runId: number,
) {
  const run = requireRevertable(forkDb, "cleanVersion", runId);
  const items = loadChangeItems(forkDb, run.id);
  const log = logger();
  let filesRestored = 0;
  for (const item of items.filter((entry) => entry.action === "moveFile")) {
    if (!isMoveAfter(item.after) || !isMoveBefore(item.before)) continue;
    try {
      restoreFromQuarantine(item.after.folder, { from: item.before.path, to: item.after.path });
      guardedUpdate(
        aurralDb,
        "library_media_files",
        item.targetId,
        { path: item.after.path },
        { path: item.before.path },
      );
      filesRestored += 1;
    } catch (error) {
      log.add(
        `File not restored (${item.after.path}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const result = revertItems(
    aurralDb,
    items.filter((entry) => entry.action !== "moveFile"),
  );
  result.skipped.forEach((message) => log.add(message));
  forkDb.transaction(() => {
    forkDb.prepare("DELETE FROM fork_clean_quarantine WHERE run_id = ?").run(run.id);
    log.add(
      `Restored ${result.restored} rows and ${filesRestored} files; released the held-back tracks.`,
    );
    setRunStatus(forkDb, run.id, "reverted", { log: [...run.log, ...log.entries] });
  })();
  return {
    status: "reverted" as const,
    runId: run.id,
    restored: result.restored,
    filesRestored,
    skipped: result.skipped,
  };
}

export function listQuarantine(forkDb: Database.Database, limit = 200) {
  const hasReplacement = hasReplacementColumns(forkDb);
  const rows = forkDb
    .prepare<[number], Record<string, unknown>>(
      `SELECT track_id, path, run_id, mode, confidence, reasons_json, file_moved_to${
        hasReplacement
          ? ", replacement_status, replacement_detail, replacement_track_id, replacement_job_id, attempts, updated_at"
          : ""
      } FROM fork_clean_quarantine ORDER BY created_at DESC, track_id LIMIT ?`,
    )
    .all(limit);
  return rows.map((row) => ({
    trackId: Number(row.track_id),
    path: typeof row.path === "string" ? row.path : null,
    runId: Number(row.run_id),
    mode: String(row.mode),
    confidence: String(row.confidence),
    reasons: strings(JSON.parse(String(row.reasons_json ?? "[]"))),
    fileMovedTo: typeof row.file_moved_to === "string" ? strings(JSON.parse(row.file_moved_to)) : [],
    replacementStatus: hasReplacement ? String(row.replacement_status ?? "pending") : "pending",
    replacementDetail:
      typeof row.replacement_detail === "string" ? row.replacement_detail : null,
    replacementTrackId:
      typeof row.replacement_track_id === "number" ? row.replacement_track_id : null,
    replacementJobId: typeof row.replacement_job_id === "string" ? row.replacement_job_id : null,
    attempts: typeof row.attempts === "number" ? row.attempts : 0,
    replacementUpdatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
  }));
}

// --- Replacement tracking (used by cleanReplacementProcessor) ----------------

export type FlaggedReplacementRow = {
  trackId: number;
  path: string | null;
  runId: number;
  mode: string;
  reasons: string[];
  confidence: string;
  replacementStatus: string;
  replacementDetail: string | null;
  replacementTrackId: number | null;
  replacementJobId: string | null;
  replacementBaseline: string | null;
  attempts: number;
  updatedAt: number;
};

const REPLACEMENT_COLUMNS = new Set([
  "replacement_status",
  "replacement_detail",
  "replacement_track_id",
  "replacement_job_id",
  "replacement_baseline",
  "attempts",
  "updated_at",
]);

export function hasReplacementColumns(db: Database.Database) {
  const cols = db
    .prepare<[], { name: string }>("PRAGMA table_info(fork_clean_quarantine)")
    .all()
    .map((row) => row.name);
  return REPLACEMENT_COLUMNS.has([...cols].find((col) => REPLACEMENT_COLUMNS.has(col)) ?? "");
}

/** Every quarantined track with its replacement state, oldest track first. */
export function flaggedReplacementRows(db: Database.Database): FlaggedReplacementRow[] {
  if (!hasReplacementColumns(db)) return [];
  return db
    .prepare<[], Record<string, unknown>>(
      `SELECT track_id, path, run_id, mode, reasons_json, confidence, replacement_status,
         replacement_detail, replacement_track_id, replacement_job_id, replacement_baseline,
         attempts, updated_at FROM fork_clean_quarantine ORDER BY track_id`,
    )
    .all()
    .map((row) => ({
      trackId: Number(row.track_id),
      path: typeof row.path === "string" ? row.path : null,
      runId: Number(row.run_id),
      mode: String(row.mode),
      reasons: strings(JSON.parse(String(row.reasons_json ?? "[]"))),
      confidence: String(row.confidence),
      replacementStatus: String(row.replacement_status ?? "pending"),
      replacementDetail:
        typeof row.replacement_detail === "string" ? row.replacement_detail : null,
      replacementTrackId:
        typeof row.replacement_track_id === "number" ? row.replacement_track_id : null,
      replacementJobId:
        typeof row.replacement_job_id === "string" ? row.replacement_job_id : null,
      replacementBaseline:
        typeof row.replacement_baseline === "string" ? row.replacement_baseline : null,
      attempts: typeof row.attempts === "number" ? row.attempts : 0,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
    }));
}

export type ReplacementStatePatch = {
  status?: string;
  detail?: string | null;
  mode?: string;
  twinTrackId?: number | null;
  jobId?: string | null;
  baseline?: string | null;
  attempts?: number;
};

/** Persist one track's replacement progress. No-op before migration 5. */
export function updateReplacementState(
  db: Database.Database,
  trackId: number,
  patch: ReplacementStatePatch,
): boolean {
  if (!hasReplacementColumns(db)) return false;
  const sets: string[] = ["updated_at = unixepoch()"];
  const values: unknown[] = [];
  if (patch.status !== undefined) {
    sets.push("replacement_status = ?");
    values.push(patch.status);
  }
  if (patch.detail !== undefined) {
    sets.push("replacement_detail = ?");
    values.push(patch.detail);
  }
  if (patch.mode !== undefined) {
    sets.push("mode = ?");
    values.push(patch.mode);
  }
  if (patch.twinTrackId !== undefined) {
    sets.push("replacement_track_id = ?");
    values.push(patch.twinTrackId);
  }
  if (patch.jobId !== undefined) {
    sets.push("replacement_job_id = ?");
    values.push(patch.jobId);
  }
  if (patch.baseline !== undefined) {
    sets.push("replacement_baseline = ?");
    values.push(patch.baseline);
  }
  if (patch.attempts !== undefined) {
    sets.push("attempts = ?");
    values.push(patch.attempts);
  }
  values.push(trackId);
  const statement = db.prepare(
    `UPDATE fork_clean_quarantine SET ${sets.join(", ")} WHERE track_id = ?`,
  ) as unknown as { run: (...params: unknown[]) => unknown };
  statement.run(...values);
  return true;
}

export type TrackFileMove = QuarantineMove & { mediaId: number; trackId: number };

/**
 * The full "hold back a replaced clean copy" effects in one recorded batch:
 * files moved into `folder`, playlist rows removed, tracks unmonitored.
 * Everything is saved under `runId` in a single saveChangeItems call (which
 * replaces the run's items), so reverting that run undoes all of it. The
 * caller restores `moves` if a later step fails.
 */
export function holdBackAndQuarantine(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  runId: number,
  trackIds: readonly number[],
  folder: string,
  libraryRoot: string | null,
): { moves: TrackFileMove[]; log: string[] } {
  const log = logger();
  const moves = moveFiles(aurralDb, trackIds, folder, libraryRoot, log);
  const items = rowItems(aurralDb, trackIds, "hide");
  applyItems(aurralDb, items);
  const moveItems: ChangeItem[] = moves.map((move) => ({
    target: "file",
    targetId: String(move.mediaId),
    action: "moveFile",
    before: { path: move.from },
    after: { path: move.to, folder },
  }));
  saveChangeItems(forkDb, runId, [...items, ...moveItems]);
  return { moves, log: log.entries };
}

/** Undo a holdBackAndQuarantine file batch (best effort; used when a later step fails). */
export function restoreTrackFiles(
  aurralDb: Database.Database,
  folder: string,
  moves: readonly TrackFileMove[],
) {
  for (const move of moves) {
    try {
      restoreFromQuarantine(folder, move);
      guardedUpdate(
        aurralDb,
        "library_media_files",
        String(move.mediaId),
        { path: move.to },
        { path: move.from },
      );
    } catch {
      // Best effort: the move stays recorded under the run, so revert can retry.
    }
  }
}
