// fork.db cache for catalog fallback results (fork_artists / fork_albums /
// fork_tracks / fork_source_refs), so a provider-only artist page loads warm
// with zero provider calls. Only fallback results are stored here; artists
// MusicBrainz knows fully stay in Aurral's own caches.

import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { mergeKey } from "./registry.ts";
import type { ProviderAlbum, ProviderArtist, ProviderTrack, SourceRef } from "./types.ts";

export type CachedCatalog = {
  forkId: string;
  artist: ProviderArtist;
  albums: (ProviderAlbum & { forkId: string })[];
  fallback: "emptyCatalog" | "missingArtist";
  refreshedAt: number;
};

const hash = (value: string) =>
  crypto.createHash("sha256").update(value).digest("hex").slice(0, 20);

export const artistForkId = (artistName: string) => `fork-artist-${hash(mergeKey(artistName))}`;
export const albumForkId = (
  artistId: string,
  album: Pick<ProviderAlbum, "title" | "primaryType">,
) => `fork-album-${hash(`${artistId}|${mergeKey(album.title, album.primaryType)}`)}`;
export const trackForkId = (albumId: string, track: Pick<ProviderTrack, "title" | "trackNumber">) =>
  `fork-track-${hash(`${albumId}|${track.trackNumber ?? ""}|${mergeKey(track.title)}`)}`;

/** 1 explicit, 0 not explicit, 2 clean/edited, null unknown. */
export function explicitCode(explicit: boolean | null | undefined, cleanEdit = false) {
  if (cleanEdit) return 2;
  if (explicit === null || explicit === undefined) return null;
  return explicit ? 1 : 0;
}

function decodeExplicit(value: unknown) {
  if (value === 1) return true;
  return value === 0 || value === 2 ? false : null;
}
const text = (value: unknown) => (typeof value === "string" ? value : null);
const num = (value: unknown) => (typeof value === "number" ? value : null);

function saveRefs(
  db: Database.Database,
  kind: "artist" | "album" | "track",
  forkId: string,
  refs: SourceRef[],
) {
  db.prepare("DELETE FROM fork_source_refs WHERE entity_kind = ? AND entity_fork_id = ?").run(
    kind,
    forkId,
  );
  const insert = db.prepare(
    "INSERT OR REPLACE INTO fork_source_refs (entity_kind, entity_fork_id, provider_id, external_id, url) VALUES (?, ?, ?, ?, ?)",
  );
  for (const ref of refs) insert.run(kind, forkId, ref.providerId, ref.externalId, ref.url ?? null);
}

function loadRefs(db: Database.Database, kind: string, forkId: string): SourceRef[] {
  const rows: unknown[] = db
    .prepare(
      "SELECT provider_id, external_id, url FROM fork_source_refs WHERE entity_kind = ? AND entity_fork_id = ? ORDER BY provider_id",
    )
    .all(kind, forkId);
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const providerId = text(Reflect.get(row, "provider_id"));
    const externalId = text(Reflect.get(row, "external_id"));
    return providerId && externalId
      ? [{ providerId, externalId, url: text(Reflect.get(row, "url")) }]
      : [];
  });
}

function saveArtistRow(
  db: Database.Database,
  forkId: string,
  artist: ProviderArtist,
  fallback: "emptyCatalog" | "missingArtist",
) {
  if (artist.mbid)
    db.prepare("UPDATE fork_artists SET mbid = NULL WHERE mbid = ? AND fork_id != ?").run(
      artist.mbid,
      forkId,
    );
  db.prepare(
    `INSERT INTO fork_artists (fork_id, mbid, name, sort_name, image_url, genres_json, fallback, refreshed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(fork_id) DO UPDATE SET mbid = excluded.mbid, name = excluded.name, sort_name = excluded.sort_name,
       image_url = excluded.image_url, genres_json = excluded.genres_json, fallback = excluded.fallback, refreshed_at = unixepoch()`,
  ).run(
    forkId,
    artist.mbid ?? null,
    artist.name,
    artist.sortName ?? null,
    artist.imageUrl ?? null,
    JSON.stringify(artist.genres ?? []),
    fallback,
  );
  saveRefs(db, "artist", forkId, artist.sources);
}

function replaceAlbums(db: Database.Database, forkId: string, albums: ProviderAlbum[]) {
  const old: unknown[] = db
    .prepare("SELECT fork_id FROM fork_albums WHERE artist_fork_id = ?")
    .pluck()
    .all(forkId);
  // Keep rows that are still listed: deleting them would cascade away the
  // cached tracklist/details every time the catalog is refreshed.
  const kept = new Set(albums.map((album) => albumForkId(forkId, album)));
  const dropRefs = db.prepare(
    "DELETE FROM fork_source_refs WHERE entity_kind = 'album' AND entity_fork_id = ?",
  );
  const dropAlbum = db.prepare("DELETE FROM fork_albums WHERE fork_id = ?");
  for (const id of old) {
    if (kept.has(String(id))) continue;
    dropRefs.run(id);
    dropAlbum.run(id);
  }
  const insert = db.prepare(
    `INSERT OR REPLACE INTO fork_albums (fork_id, artist_fork_id, mbid, title, primary_type, release_date, cover_url, explicit, track_count, refreshed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`,
  );
  for (const album of albums) {
    const id = albumForkId(forkId, album);
    insert.run(
      id,
      forkId,
      album.mbid ?? null,
      album.title,
      album.primaryType ?? null,
      album.releaseDate ?? null,
      album.coverUrl ?? null,
      explicitCode(album.explicit),
      album.trackCount ?? null,
    );
    saveRefs(db, "album", id, album.sources);
  }
}

/** Replace the cached catalog for one artist (one transaction). */
export function saveCatalog(
  db: Database.Database,
  artist: ProviderArtist,
  albums: ProviderAlbum[],
  fallback: "emptyCatalog" | "missingArtist",
) {
  const forkId = artistForkId(artist.name);
  db.transaction(() => {
    saveArtistRow(db, forkId, artist, fallback);
    replaceAlbums(db, forkId, albums);
  })();
  return forkId;
}

/** Cache an album's track list (from an album page lookup). */
export function saveAlbumTracks(
  db: Database.Database,
  albumId: string,
  tracks: (ProviderTrack & { cleanEdit?: boolean })[],
) {
  db.transaction(() => {
    db.prepare("DELETE FROM fork_tracks WHERE album_fork_id = ?").run(albumId);
    const insert = db.prepare(
      "INSERT OR REPLACE INTO fork_tracks (fork_id, album_fork_id, title, track_number, disc_number, duration_ms, isrc, explicit, preview_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const track of tracks) {
      const id = trackForkId(albumId, track);
      insert.run(
        id,
        albumId,
        track.title,
        track.trackNumber ?? null,
        track.discNumber ?? 1,
        track.durationMs ?? null,
        track.isrc ?? null,
        explicitCode(track.explicit, track.cleanEdit),
        track.previewUrl ?? null,
      );
      saveRefs(db, "track", id, track.sources);
    }
  })();
}

export function loadAlbumTracks(db: Database.Database, albumId: string): ProviderTrack[] {
  const rows: unknown[] = db
    .prepare("SELECT * FROM fork_tracks WHERE album_fork_id = ? ORDER BY track_number, title")
    .all(albumId);
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const get = (key: string): unknown => Reflect.get(row, key);
    const forkId = text(get("fork_id")) ?? "";
    return [
      {
        title: text(get("title")) ?? "",
        artistName: "",
        trackNumber: num(get("track_number")),
        discNumber: num(get("disc_number")) ?? 1,
        durationMs: num(get("duration_ms")),
        isrc: text(get("isrc")),
        explicit: decodeExplicit(get("explicit")),
        previewUrl: text(get("preview_url")),
        sources: loadRefs(db, "track", forkId),
      },
    ];
  });
}

/** Cached catalog when fresher than maxAgeSeconds, else null. */
export function loadCatalog(
  db: Database.Database,
  artistName: string,
  maxAgeSeconds: number,
  now = Math.floor(Date.now() / 1000),
): CachedCatalog | null {
  const forkId = artistForkId(artistName);
  const row: unknown = db.prepare("SELECT * FROM fork_artists WHERE fork_id = ?").get(forkId);
  if (!row || typeof row !== "object") return null;
  const get = (key: string): unknown => Reflect.get(row, key);
  const refreshedAt = num(get("refreshed_at")) ?? 0;
  if (now - refreshedAt > maxAgeSeconds) return null;
  const fallback = get("fallback") === "emptyCatalog" ? "emptyCatalog" : "missingArtist";
  let genres: string[] = [];
  try {
    const parsed: unknown = JSON.parse(text(get("genres_json")) ?? "[]");
    genres = Array.isArray(parsed)
      ? parsed.filter((genre): genre is string => typeof genre === "string")
      : [];
  } catch {
    genres = [];
  }
  const artist: ProviderArtist = {
    name: text(get("name")) ?? artistName,
    sortName: text(get("sort_name")),
    mbid: text(get("mbid")),
    imageUrl: text(get("image_url")),
    genres,
    sources: loadRefs(db, "artist", forkId),
  };
  const albumRows: unknown[] = db
    .prepare("SELECT * FROM fork_albums WHERE artist_fork_id = ? ORDER BY release_date, title")
    .all(forkId);
  const albums = albumRows.flatMap((albumRow) => {
    if (!albumRow || typeof albumRow !== "object") return [];
    const at = (key: string): unknown => Reflect.get(albumRow, key);
    const id = text(at("fork_id")) ?? "";
    return [
      {
        forkId: id,
        title: text(at("title")) ?? "",
        artistName: artist.name,
        primaryType: text(at("primary_type")),
        releaseDate: text(at("release_date")),
        coverUrl: text(at("cover_url")),
        mbid: text(at("mbid")),
        explicit: decodeExplicit(at("explicit")),
        trackCount: num(at("track_count")),
        sources: loadRefs(db, "album", id),
      },
    ];
  });
  return { forkId, artist, albums, fallback, refreshedAt };
}
