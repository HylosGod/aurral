// Throwaway aurral.db + fork.db for fork change-run tests (never live data).
import Database from "better-sqlite3";
import { createAurral3Schema } from "../../backend/config/aurral-3-schema.ts";
import { migrateForkDb } from "../../backend/fork/db/forkDb.ts";

export function fixtureForkDb() {
  const db = new Database(":memory:");
  migrateForkDb(db);
  return db;
}

export function fixtureAurralDb() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  createAurral3Schema(db);
  // Playlists live in config/migrations.ts; the fixture only needs their shape.
  db.exec(`
    CREATE TABLE IF NOT EXISTS playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS playlist_tracks (
      membership_id TEXT NOT NULL,
      playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      library_track_id INTEGER,
      library_album_id INTEGER,
      artist_name TEXT NOT NULL,
      track_name TEXT NOT NULL,
      PRIMARY KEY (playlist_id, membership_id)
    );
  `);
  return db;
}

type TrackInput = {
  title: string;
  artist: string;
  album?: string;
  path: string;
  mbid?: string | null;
  artistMbid?: string | null;
  durationMs?: number | null;
  metadata?: Record<string, unknown>;
};

const now = 1_700_000_000_000;

function artistId(db: Database.Database, name: string) {
  const found = db
    .prepare<[string], { id: number }>("SELECT id FROM library_artists WHERE name = ?")
    .get(name);
  if (found) return found.id;
  return Number(
    db
      .prepare(
        "INSERT INTO library_artists (identity_key, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(`name:${name}`, name, now, now).lastInsertRowid,
  );
}

function albumId(db: Database.Database, artist: number, title: string) {
  const found = db
    .prepare<[string, number], { id: number }>(
      "SELECT id FROM library_albums WHERE title = ? AND artist_id = ?",
    )
    .get(title, artist);
  if (found) return found.id;
  return Number(
    db
      .prepare(
        "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(`album:${artist}:${title}`, artist, title, now, now).lastInsertRowid,
  );
}

export function addTrack(db: Database.Database, input: TrackInput) {
  const artist = artistId(db, input.artist);
  const album = albumId(db, artist, input.album ?? "Album");
  const trackId = Number(
    db
      .prepare(
        `INSERT INTO library_tracks (identity_key, mbid, title, artist_name, artist_mbid, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `path:${input.path}`,
        input.mbid ?? null,
        input.title,
        input.artist,
        input.artistMbid ?? null,
        JSON.stringify(input.metadata ?? {}),
        now,
        now,
      ).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO library_media_files (track_id, album_id, source, path, duration_ms, created_at, updated_at)
     VALUES (?, ?, 'library', ?, ?, ?, ?)`,
  ).run(trackId, album, input.path, input.durationMs ?? 200_000, now, now);
  return { trackId, albumId: album, artistId: artist };
}

export function addPlaylistEntry(db: Database.Database, trackId: number, membership: string) {
  db.prepare("INSERT OR IGNORE INTO playlists (id, name) VALUES ('p1', 'Mix')").run();
  db.prepare(
    "INSERT INTO playlist_tracks (membership_id, playlist_id, position, library_track_id, artist_name, track_name) VALUES (?, 'p1', ?, ?, 'A', 'T')",
  ).run(membership, trackId, trackId);
}

export function addBeetsEntry(
  forkDb: Database.Database,
  entry: {
    path: string;
    recordingMbid?: string | null;
    releaseMbid?: string | null;
    releaseGroupMbid?: string | null;
    artistMbid?: string | null;
    albumArtistMbid?: string | null;
    identified?: boolean;
    flex?: Record<string, string>;
  },
) {
  forkDb
    .prepare(
      "INSERT OR IGNORE INTO fork_outside_index_sources (id, kind, label, enabled) VALUES ('beets', 'beets', 'Beets', 1)",
    )
    .run();
  forkDb
    .prepare(
      `INSERT INTO fork_outside_index_entries (source_id, path, recording_mbid, release_mbid, release_group_mbid,
         artist_mbid, album_artist_mbid, identified, flex_json)
       VALUES ('beets', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.path,
      entry.recordingMbid ?? null,
      entry.releaseMbid ?? null,
      entry.releaseGroupMbid ?? null,
      entry.artistMbid ?? null,
      entry.albumArtistMbid ?? null,
      entry.identified === false ? 0 : 1,
      JSON.stringify(entry.flex ?? {}),
    );
}

export const mbid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
