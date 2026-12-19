// Duplicate artist/album cleanup for the library (aurral.db).
//
// Only entries that share a normalized name and cannot be two different
// MusicBrainz entities are offered: at most one row in a group may carry a
// real MBID. Provider-only rows (fork IDs) or MBID-less rows merge into the
// real one. Every merge is previewed with counts and applied in one
// transaction; files are re-pointed, never deleted.

import type Database from "better-sqlite3";

export type DuplicateEntry = {
  id: number;
  name: string;
  mbid: string | null;
  identityKey: string;
  managed: boolean;
  albumCount: number;
  trackCount: number;
  fileCount: number;
};

export type DuplicateGroup = {
  kind: "artist" | "album";
  key: string;
  entries: DuplicateEntry[];
  recommendedKeepId: number;
};

export type DuplicateReport = { artists: DuplicateGroup[]; albums: DuplicateGroup[] };

export type MergeRequest = { keepId: number; mergeIds: number[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const normalizeEntityName = (value: unknown) =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const realMbid = (value: unknown) => {
  const text = String(value ?? "").trim();
  return UUID.test(text) ? text : null;
};

export class DuplicateMergeError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "DuplicateMergeError";
    this.status = status;
  }
}

function recommend(entries: DuplicateEntry[]) {
  const scored = [...entries].sort(
    (a, b) =>
      Number(Boolean(realMbid(b.mbid))) - Number(Boolean(realMbid(a.mbid))) ||
      b.fileCount - a.fileCount ||
      Number(b.managed) - Number(a.managed) ||
      a.id - b.id,
  );
  return scored[0]?.id ?? entries[0]!.id;
}

function artistEntries(db: Database.Database): DuplicateEntry[] {
  const rows = db
    .prepare<[], {
      id: number;
      name: string;
      mbid: string | null;
      identity_key: string;
      managed: number;
      album_count: number;
    }>(
      `SELECT artist.id, artist.name, artist.mbid, artist.identity_key,
              EXISTS (SELECT 1 FROM library_management AS m
                      WHERE m.entity_kind='artist' AND m.entity_id=artist.id) AS managed,
              (SELECT COUNT(*) FROM library_albums AS album WHERE album.artist_id=artist.id) AS album_count
       FROM library_artists AS artist`,
    )
    .all();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    mbid: row.mbid,
    identityKey: row.identity_key,
    managed: row.managed === 1,
    albumCount: row.album_count,
    trackCount: 0,
    fileCount: 0,
  }));
}

function albumEntries(db: Database.Database): (DuplicateEntry & { artistName: string })[] {
  const rows = db
    .prepare<[], {
      id: number;
      title: string;
      album_artist: string | null;
      artist_name: string | null;
      mbid: string | null;
      release_group_mbid: string | null;
      identity_key: string;
      managed: number;
      track_count: number;
      file_count: number;
    }>(
      `SELECT album.id, album.title, album.album_artist, artist.name AS artist_name,
              album.mbid, album.release_group_mbid, album.identity_key,
              EXISTS (SELECT 1 FROM library_management AS m
                      WHERE m.entity_kind='album' AND m.entity_id=album.id) AS managed,
              (SELECT COUNT(DISTINCT link.track_id) FROM library_album_tracks AS link
               WHERE link.album_id=album.id) AS track_count,
              (SELECT COUNT(*) FROM library_media_files AS media
               WHERE media.album_id=album.id AND media.available=1) AS file_count
       FROM library_albums AS album
       LEFT JOIN library_artists AS artist ON artist.id=album.artist_id`,
    )
    .all();
  return rows.map((row) => ({
    id: row.id,
    name: row.title,
    mbid: realMbid(row.release_group_mbid) ?? realMbid(row.mbid),
    identityKey: row.identity_key,
    managed: row.managed === 1,
    albumCount: 0,
    trackCount: row.track_count,
    fileCount: row.file_count,
    artistName: row.album_artist || row.artist_name || "",
  }));
}

function groups<T extends DuplicateEntry & { artistName?: string }>(
  kind: "artist" | "album",
  entries: T[],
  keyOf: (entry: T) => string,
): DuplicateGroup[] {
  const byKey = new Map<string, T[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!key) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), entry]);
  }
  return [...byKey.entries()]
    .filter(([, list]) => list.length > 1)
    // Two real MusicBrainz identities are never the same entity.
    .filter(([, list]) => {
      // Two rows with the same real MBID are duplicates; two different
      // MusicBrainz identities never are.
      const mbids = new Set(
        list.flatMap((entry) => {
          const mbid = realMbid(entry.mbid);
          return mbid ? [mbid.toLowerCase()] : [];
        }),
      );
      return mbids.size <= 1;
    })
    .map(([key, list]) => ({
      kind,
      key,
      entries: list.map(({ artistName: _artistName, ...entry }) => entry),
      recommendedKeepId: recommend(list.map(({ artistName: _artistName, ...entry }) => entry)),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function findDuplicates(db: Database.Database): DuplicateReport {
  return {
    artists: groups("artist", artistEntries(db), (entry) => normalizeEntityName(entry.name)),
    albums: groups(
      "album",
      albumEntries(db),
      (entry) => `${normalizeEntityName(entry.artistName)}|${normalizeEntityName(entry.name)}`,
    ),
  };
}

function assertMergeRequest(keepId: number, mergeIds: number[], groupKeyOf: (id: number) => string | null) {
  const ids = [...new Set(mergeIds)].filter((id) => id !== keepId);
  if (!Number.isSafeInteger(keepId) || keepId <= 0) throw new DuplicateMergeError("Invalid album/artist to keep");
  if (ids.length === 0) throw new DuplicateMergeError("Nothing to merge");
  const keepKey = groupKeyOf(keepId);
  if (!keepKey) throw new DuplicateMergeError("The entry to keep was not found", 404);
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new DuplicateMergeError("Invalid entry to merge");
    if (groupKeyOf(id) !== keepKey) {
      throw new DuplicateMergeError("Only entries with the same name can be merged");
    }
  }
  return ids;
}

const moveManagement = (
  db: Database.Database,
  kind: "artist" | "album",
  keepId: number,
  mergeId: number,
) => {
  const kept = db
    .prepare("SELECT 1 FROM library_management WHERE entity_kind=? AND entity_id=? LIMIT 1")
    .get(kind, keepId);
  if (kept) {
    db.prepare("DELETE FROM library_management WHERE entity_kind=? AND entity_id=?").run(kind, mergeId);
  } else {
    db.prepare("UPDATE library_management SET entity_id=? WHERE entity_kind=? AND entity_id=?").run(
      keepId,
      kind,
      mergeId,
    );
  }
};

const moveArtwork = (db: Database.Database, kind: "artist" | "album", keepId: number, mergeId: number) => {
  db.prepare(
    `INSERT OR IGNORE INTO custom_artwork (entity_kind, entity_id, content_type, source_url, updated_at)
     SELECT entity_kind, ?, content_type, source_url, updated_at FROM custom_artwork
     WHERE entity_kind=? AND entity_id=?`,
  ).run(keepId, kind, mergeId);
  db.prepare("DELETE FROM custom_artwork WHERE entity_kind=? AND entity_id=?").run(kind, mergeId);
};

const dropDerivedRows = (db: Database.Database, kind: "artist" | "album", mergeId: number) => {
  db.prepare("DELETE FROM library_search_documents WHERE entity_kind=? AND entity_id=?").run(kind, mergeId);
  db.prepare("DELETE FROM library_entity_genres WHERE entity_kind=? AND entity_id=?").run(kind, mergeId);
};

export function mergeArtists(db: Database.Database, request: MergeRequest) {
  const keyOf = (id: number) => {
    const row = db.prepare<[number], { name: string }>("SELECT name FROM library_artists WHERE id=?").get(id);
    return row ? normalizeEntityName(row.name) : null;
  };
  const ids = assertMergeRequest(request.keepId, request.mergeIds, keyOf);
  return db.transaction(() => {
    for (const mergeId of ids) {
      db.prepare("UPDATE library_albums SET artist_id=? WHERE artist_id=?").run(request.keepId, mergeId);
      db.prepare(
        `INSERT OR IGNORE INTO library_release_calendar
           (release_group_mbid, artist_id, title, release_date, release_type, secondary_types_json,
            release_statuses_json, present, refreshed_at, created_at, updated_at)
         SELECT release_group_mbid, ?, title, release_date, release_type, secondary_types_json,
                release_statuses_json, present, refreshed_at, created_at, updated_at
         FROM library_release_calendar WHERE artist_id=?`,
      ).run(request.keepId, mergeId);
      db.prepare("DELETE FROM library_release_calendar WHERE artist_id=?").run(mergeId);
      moveManagement(db, "artist", request.keepId, mergeId);
      moveArtwork(db, "artist", request.keepId, mergeId);
      dropDerivedRows(db, "artist", mergeId);
      db.prepare("DELETE FROM library_artists WHERE id=?").run(mergeId);
    }
    return { merged: ids.length, keepId: request.keepId, touchedArtists: [request.keepId] };
  }).immediate();
}

export function mergeAlbums(db: Database.Database, request: MergeRequest) {
  const keyOf = (id: number) => {
    const row = db
      .prepare<[number], { title: string; artist_name: string | null; album_artist: string | null }>(
        `SELECT album.title, artist.name AS artist_name, album.album_artist
         FROM library_albums AS album LEFT JOIN library_artists AS artist ON artist.id=album.artist_id
         WHERE album.id=?`,
      )
      .get(id);
    return row
      ? `${normalizeEntityName(row.album_artist || row.artist_name)}|${normalizeEntityName(row.title)}`
      : null;
  };
  const ids = assertMergeRequest(request.keepId, request.mergeIds, keyOf);
  return db.transaction(() => {
    const keepTracks = db
      .prepare<[number], { track_id: number; title: string; mbid: string | null }>(
        `SELECT link.track_id, track.title, track.mbid
         FROM library_album_tracks AS link JOIN library_tracks AS track ON track.id=link.track_id
         WHERE link.album_id=?`,
      )
      .all(request.keepId);
    const byTitle = new Map<string, number>();
    const byMbid = new Map<string, number>();
    for (const track of keepTracks) {
      byTitle.set(normalizeEntityName(track.title), track.track_id);
      if (track.mbid) byMbid.set(track.mbid.toLowerCase(), track.track_id);
    }
    let movedFiles = 0;
    for (const mergeId of ids) {
      const tracks = db
        .prepare<[number], { track_id: number; title: string; mbid: string | null; disc_number: number; track_number: number }>(
          `SELECT link.track_id, track.title, track.mbid, link.disc_number, link.track_number
           FROM library_album_tracks AS link JOIN library_tracks AS track ON track.id=link.track_id
           WHERE link.album_id=?`,
        )
        .all(mergeId);
      for (const track of tracks) {
        const target =
          (track.mbid ? byMbid.get(track.mbid.toLowerCase()) : undefined) ??
          byTitle.get(normalizeEntityName(track.title)) ??
          null;
        if (target != null && target !== track.track_id) {
          const moved = db
            .prepare(
              `UPDATE library_media_files SET track_id=?, album_id=?
               WHERE track_id=? AND (album_id=? OR album_id IS NULL)`,
            )
            .run(target, request.keepId, track.track_id, mergeId).changes;
          movedFiles += Number(moved);
          db.prepare("UPDATE play_events SET track_id=? WHERE track_id=?").run(target, track.track_id);
          db.prepare("DELETE FROM library_album_tracks WHERE album_id=? AND track_id=?").run(
            mergeId,
            track.track_id,
          );
          const stillUsed = db
            .prepare(
              `SELECT 1 FROM library_album_tracks WHERE track_id=?
               UNION SELECT 1 FROM library_media_files WHERE track_id=? LIMIT 1`,
            )
            .get(track.track_id, track.track_id);
          if (!stillUsed) db.prepare("DELETE FROM library_tracks WHERE id=?").run(track.track_id);
        } else {
          // No twin in the kept album: keep the track, attach it to the kept album.
          db.prepare(
            `INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
             VALUES (?, ?, ?, ?, strftime('%s','now')*1000)`,
          ).run(request.keepId, track.track_id, track.disc_number, track.track_number);
          db.prepare("DELETE FROM library_album_tracks WHERE album_id=? AND track_id=?").run(
            mergeId,
            track.track_id,
          );
          db.prepare("UPDATE library_media_files SET album_id=? WHERE track_id=? AND album_id=?").run(
            request.keepId,
            track.track_id,
            mergeId,
          );
          byTitle.set(normalizeEntityName(track.title), track.track_id);
          if (track.mbid) byMbid.set(track.mbid.toLowerCase(), track.track_id);
        }
      }
      db.prepare("UPDATE playlist_tracks SET library_album_id=? WHERE library_album_id=?").run(
        request.keepId,
        mergeId,
      );
      db.prepare(
        `INSERT OR IGNORE INTO library_album_credits (album_id, artist_mbid)
         SELECT ?, artist_mbid FROM library_album_credits WHERE album_id=?`,
      ).run(request.keepId, mergeId);
      db.prepare("DELETE FROM library_album_credits WHERE album_id=?").run(mergeId);
      moveManagement(db, "album", request.keepId, mergeId);
      moveArtwork(db, "album", request.keepId, mergeId);
      dropDerivedRows(db, "album", mergeId);
      db.prepare("DELETE FROM library_albums WHERE id=?").run(mergeId);
    }
    return {
      merged: ids.length,
      keepId: request.keepId,
      movedFiles,
      touchedAlbums: [request.keepId],
    };
  }).immediate();
}
