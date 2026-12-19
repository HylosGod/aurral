// Fork catalog search merge: provider-only artists and albums (cached in
// fork.db by the catalog fallback) are appended to Aurral's own search results.
//
// MusicBrainz (Aurral's primary catalogue) always wins a duplicate. Fork hits
// carry fork-local IDs (`fork-artist-...`, `fork-album-...`), so a result that
// exists nowhere in MusicBrainz is still addressable. See docs/FORK.md.
//
// Wiring points (upstream calls into this module):
//   backend/services/providers/metadataProvider.ts:
//     searchArtists(), searchAlbums(), searchUnifiedCatalog()
// They back /api/search and /api/search/unified alike.

import { getNormalizedText } from "../../services/providers/metadataRanking.ts";
import { toNormalizedSearchArtist } from "../../services/providers/metadataMappers.ts";
import type { NormalizedArtist } from "../../services/providers/metadataMappers.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { peekForkDb } from "../db/forkDb.ts";

/** Shape-compatible with metadataProvider's internal AlbumSearchItem. */
export type ForkAlbumSearchItem = {
  id: string;
  title: string;
  artistName: string;
  artistId: string | null;
  type: string;
  secondaryTypes: string[];
  releaseDate: string | null;
  coverUrl: string | null;
  images: { kind: string; url: string }[];
  inLibrary: boolean;
  score: number;
  listeners: number;
  releaseStatuses: string[];
};

type ForkArtistRow = {
  fork_id: string;
  name: string;
  sort_name: string | null;
  image_url: string | null;
  genres_json: string | null;
  mbid: string | null;
};

type ForkAlbumRow = {
  fork_id: string;
  title: string;
  primary_type: string | null;
  release_date: string | null;
  cover_url: string | null;
  track_count: number | null;
  artist_fork_id: string;
  artist_name: string;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const num = (value: unknown) => (typeof value === "number" ? value : null);
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;

/** Read DB rows without trusting a type assertion about SQLite output. */
function asRow(row: unknown) {
  return isRecord(row) ? row : null;
}

function readArtistRow(row: unknown): ForkArtistRow | null {
  const entry = asRow(row);
  if (!entry) return null;
  const forkId = text(entry.fork_id);
  if (!forkId) return null;
  return {
    fork_id: forkId,
    name: text(entry.name),
    sort_name: text(entry.sort_name) || null,
    image_url: text(entry.image_url) || null,
    genres_json: text(entry.genres_json) || null,
    mbid: text(entry.mbid) || null,
  };
}

function readAlbumRow(row: unknown): ForkAlbumRow | null {
  const entry = asRow(row);
  if (!entry) return null;
  const forkId = text(entry.fork_id);
  if (!forkId) return null;
  return {
    fork_id: forkId,
    title: text(entry.title),
    primary_type: text(entry.primary_type) || null,
    release_date: text(entry.release_date) || null,
    cover_url: text(entry.cover_url) || null,
    track_count: num(entry.track_count),
    artist_fork_id: text(entry.artist_fork_id),
    artist_name: text(entry.artist_name),
  };
}

function clampLimit(limit: number) {
  return Number.isFinite(limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit))) : DEFAULT_LIMIT;
}

function queryTokens(query: string) {
  return getNormalizedText(query)
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function matchesAll(haystack: string, tokens: string[]) {
  if (!tokens.length) return true;
  const normalized = getNormalizedText(haystack);
  return tokens.every((token) => normalized.includes(token));
}

/** 100 exact title, 90 prefix, 80 word-boundary prefix, 60 substring. */
function scoreText(value: string, tokens: string[]) {
  if (!tokens.length) return 60;
  const normalized = getNormalizedText(value);
  const joined = tokens.join(" ");
  if (normalized === joined) return 100;
  if (normalized.startsWith(joined)) return 90;
  if (normalized.split(/\s+/).some((word) => tokens.every((token) => word.startsWith(token))))
    return 80;
  return 60;
}

function readGenres(raw: string | null) {
  if (!raw) return [] as string[];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
      : [];
  } catch {
    return [] as string[];
  }
}

/**
 * Append fork hits that upstream doesn't already have. MusicBrainz order is
 * preserved, so a duplicate never shifts the ranking of a real catalogue hit.
 */
export function appendMissing<T>(primary: T[], extra: T[], key: (item: T) => string): T[] {
  if (!extra.length) return primary;
  const seen = new Set(primary.map(key));
  const appended = extra.filter((item) => {
    const value = key(item);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
  return appended.length ? [...primary, ...appended] : primary;
}

export const artistMergeKey = (artist: { name: string }) => getNormalizedText(artist.name);
export const albumMergeKey = (album: { artistName: string; title: string }) =>
  `${getNormalizedText(album.artistName)}\u0000${getNormalizedText(album.title)}`;

/** Provider-only artists cached by the catalog fallback, best match first. */
export function forkArtistSearchItems(query: string, limit = DEFAULT_LIMIT): NormalizedArtist[] {
  const db = peekForkDb();
  if (!db) return [];
  const tokens = queryTokens(query);
  let rows: unknown[];
  try {
    rows = db
      .prepare(
        `SELECT fork_id, name, sort_name, image_url, genres_json, mbid
           FROM fork_artists
          ORDER BY refreshed_at DESC
          LIMIT 2000`,
      )
      .all();
  } catch {
    return [];
  }
  return rows
    .flatMap((row) => {
      const artist = readArtistRow(row);
      return artist ? [artist] : [];
    })
    .filter((row) => matchesAll(text(row.name), tokens))
    .map((row) => ({ row, score: scoreText(text(row.name), tokens) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, clampLimit(limit))
    .map(({ row }) =>
      toNormalizedSearchArtist({
        id: row.fork_id,
        name: row.name,
        sortName: row.sort_name ?? "",
        type: "",
        disambiguation: "",
        genres: readGenres(row.genres_json),
        aliases: [],
        image: text(row.image_url),
        listeners: null,
      }),
    );
}

/** Provider-only albums cached by the catalog fallback, best match first. */
export function forkAlbumSearchItems(query: string, limit = DEFAULT_LIMIT): ForkAlbumSearchItem[] {
  const db = peekForkDb();
  if (!db) return [];
  const tokens = queryTokens(query);
  let rows: unknown[];
  try {
    rows = db
      .prepare(
        `SELECT a.fork_id, a.title, a.primary_type, a.release_date, a.cover_url,
                a.track_count, a.artist_fork_id, ar.name AS artist_name
           FROM fork_albums a
           JOIN fork_artists ar ON ar.fork_id = a.artist_fork_id
          ORDER BY a.refreshed_at DESC
          LIMIT 2000`,
      )
      .all();
  } catch {
    return [];
  }
  return rows
    .flatMap((row) => {
      const album = readAlbumRow(row);
      return album ? [album] : [];
    })
    .map((row) => {
      const title = text(row.title);
      const artistName = text(row.artist_name);
      return {
        row,
        title,
        artistName,
        score: Math.max(scoreText(title, tokens), scoreText(artistName, tokens)),
      };
    })
    // An album matches when the title matches, or when the artist matches and
    // the query is really about that artist.
    .filter(
      ({ title, artistName }) =>
        matchesAll(title, tokens) || matchesAll(`${artistName} ${title}`, tokens),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, clampLimit(limit))
    .map(({ row, title, artistName, score }) => {
      const coverUrl = text(row.cover_url) || null;
      return {
        id: row.fork_id,
        title: title || "Untitled Release",
        artistName: artistName || "Unknown Artist",
        artistId: row.artist_fork_id || null,
        type: text(row.primary_type) || "Album",
        secondaryTypes: [] as string[],
        releaseDate: text(row.release_date) || null,
        coverUrl,
        images: coverUrl ? [{ kind: "Cover", url: coverUrl }] : [],
        inLibrary: false,
        score,
        listeners: 0,
        releaseStatuses: [] as string[],
      };
    });
}
