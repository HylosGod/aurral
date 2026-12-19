// Provider-agnostic album detail resolution for fork albums.
//
// One call fans out to every ENABLED metadata provider with `albumLookup`
// (`musicbrainz`, `deezer`, `spotify`, `discogs`, Beets-backed providers...) and
// merges the answers. No provider is hardcoded, and a single failing provider
// never hides the others. The merged tracklist is the deluxe-by-default view:
// when one provider knows bonus tracks and another knows the standard list,
// the union is what the UI shows and what the download queue receives.

import type Database from "better-sqlite3";
import { recordProviderFailure, recordProviderSuccess } from "./providerHealth.ts";
import { mergeKey, type ProviderRegistry } from "./registry.ts";
import type { ProviderAlbum, ProviderEdition, ProviderTrack, SourceRef } from "./types.ts";

export type AlbumResolutionError = { providerId: string; error: string };

export type ResolvedAlbum = {
  album: ProviderAlbum | null;
  tracks: ProviderTrack[];
  editions: ProviderEdition[];
  coverUrl: string | null;
  /** Every provider ref attached to the matched album, so matches can be cached. */
  sources: SourceRef[];
  usedProviders: string[];
  errors: AlbumResolutionError[];
};

type Options = {
  artistName: string;
  albumTitle: string;
  /** Source refs already cached for this album; a ref match is a confident match. */
  sources?: SourceRef[];
  /** MusicBrainz release-group ID when the album has one. */
  mbid?: string | null;
  signal?: AbortSignal;
  /**
   * Ask only these providers (the ones already known to have the album).
   * Null means every enabled provider.
   */
  onlyProviders?: string[] | null;
};

/** Words that mark an edition rather than a different album. */
const EDITION_WORDS =
  /\b(deluxe|expanded|bonus|anniversary|special|limited|remaster(?:ed)?|reissue|explicit|clean|instrumental|edition|version)\b/gi;
const EDITION_WORD =
  /\b(deluxe|expanded|bonus|anniversary|special|limited|remaster(?:ed)?|reissue|explicit|clean|instrumental|edition|version)\b/i;

export const canonicalAlbumTitle = (title: string | null | undefined) =>
  mergeKey(
    String(title ?? "")
      // "That's" and "Thas" are the same album.
      .replace(/['’`]/g, "")
      // The artist is matched separately: a featured credit in the title does
      // not make a different release.
      .replace(/\s*[([-]?\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]*[)\]]?/gi, " ")
      // Only edition suffixes collapse: "(Remix)", "(Live)" or "(Acoustic)"
      // are different releases, not duplicates.
      .replace(/[([][^)\]]*[)\]]/g, (group) => (EDITION_WORD.test(group) ? " " : group))
      .replace(EDITION_WORDS, " "),
  );

const hasSharedSource = (left: SourceRef[], right: SourceRef[]) =>
  left.some((a) => right.some((b) => a.providerId === b.providerId && a.externalId === b.externalId));

/** Confident same-album test; loose enough for edition suffixes, strict on artist. */
export function isSameAlbum(
  candidate: ProviderAlbum,
  primary: ProviderAlbum,
  knownSources: SourceRef[] = [],
): boolean {
  if (candidate.mbid && primary.mbid && candidate.mbid === primary.mbid) return true;
  if (hasSharedSource(candidate.sources, primary.sources)) return true;
  if (hasSharedSource(candidate.sources, knownSources)) return true;
  const artistA = mergeKey(candidate.artistName);
  const artistB = mergeKey(primary.artistName);
  const sameArtist =
    artistA === artistB ||
    (artistA.length > 2 && artistB.includes(artistA)) ||
    (artistB.length > 2 && artistA.includes(artistB));
  if (!sameArtist) return false;
  const titleA = canonicalAlbumTitle(candidate.title);
  const titleB = canonicalAlbumTitle(primary.title);
  return (
    titleA === titleB || (titleA.length > 3 && (titleB.includes(titleA) || titleA.includes(titleB)))
  );
}

const levenshtein = (a: string, b: string) => {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const grid: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i += 1) grid[i]![0] = i;
  for (let j = 0; j < cols; j += 1) grid[0]![j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      grid[i]![j] = Math.min(
        grid[i - 1]![j]! + 1,
        grid[i]![j - 1]! + 1,
        grid[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return grid[rows - 1]![cols - 1]!;
};

/** Same track spelled differently ("Steet" vs "Street"), not a different song. */
export function similarTrackTitle(left: string, right: string): boolean {
  const a = mergeKey(left);
  const b = mergeKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return levenshtein(a, b) <= Math.max(2, Math.floor(Math.max(a.length, b.length) * 0.15));
}

const mergeTrackInto = (target: ProviderTrack, track: ProviderTrack) => {
  for (const [field, value] of Object.entries(track)) {
    // Position fields belong to the provider that listed the track first:
    // Discogs vinyl sides must not renumber a digital tracklist.
    if (field === "sources" || field === "discNumber" || field === "trackNumber") continue;
    const current = (target as Record<string, unknown>)[field];
    if (current === undefined || current === null || current === "") {
      (target as Record<string, unknown>)[field] = value;
    }
  }
  const known = new Set(target.sources.map((source) => `${source.providerId}:${source.externalId}`));
  for (const source of track.sources) {
    const id = `${source.providerId}:${source.externalId}`;
    if (!known.has(id)) {
      target.sources.push(source);
      known.add(id);
    }
  }
};

/**
 * Union of all provider tracklists. Deduped by ISRC when both sides have one,
 * otherwise by normalized title (the stable key across editions, where track
 * numbers shift). First provider in priority order wins each field.
 */
export function mergeProviderTracks(lists: ProviderTrack[][]): ProviderTrack[] {
  const merged = new Map<string, ProviderTrack>();
  for (const list of lists) {
    for (const track of list) {
      const title = mergeKey(track.title);
      const isrc = track.isrc ? track.isrc.toUpperCase() : "";
      const key = `${title}|${isrc}`;
      const byTitle = [...merged.entries()].find(([k]) => k.split("|")[0] === title);
      const existing = merged.get(key) ?? byTitle?.[1];
      if (!existing) {
        merged.set(key, { ...track, sources: [...track.sources] });
        continue;
      }
      mergeTrackInto(existing, track);
    }
  }
  // Final pass: the same song spelled differently by two providers is one
  // track, not two. Positions can disagree (vinyl sides vs CD numbers), so the
  // guard is the title plus either the same position or a matching duration;
  // two different songs that share a title ("Intro") stay separate.
  const durationsMatch = (left: ProviderTrack, right: ProviderTrack) =>
    !left.durationMs ||
    !right.durationMs ||
    Math.abs(left.durationMs - right.durationMs) <= 5000;
  const sameSlot = (left: ProviderTrack, right: ProviderTrack) =>
    (left.discNumber ?? 1) === (right.discNumber ?? 1) &&
    left.trackNumber != null &&
    left.trackNumber === right.trackNumber;
  const result: ProviderTrack[] = [];
  for (const track of merged.values()) {
    const twin = result.find(
      (kept) =>
        similarTrackTitle(kept.title, track.title) &&
        (sameSlot(kept, track) || durationsMatch(kept, track)),
    );
    if (twin) {
      mergeTrackInto(twin, track);
      continue;
    }
    result.push(track);
  }
  return result.sort((a, b) => {
    const disc = (a.discNumber ?? 1) - (b.discNumber ?? 1);
    return disc || (a.trackNumber ?? 1e6) - (b.trackNumber ?? 1e6);
  });
}

export function mergeProviderEditions(lists: ProviderEdition[][]): ProviderEdition[] {
  const merged = new Map<string, ProviderEdition>();
  for (const list of lists) {
    for (const edition of list) {
      const key = mergeKey(edition.name) || edition.id;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...edition, sources: [...edition.sources] });
        continue;
      }
      if (!existing.date && edition.date) existing.date = edition.date;
      if (!existing.trackCount && edition.trackCount) existing.trackCount = edition.trackCount;
      if (!existing.tracks?.length && edition.tracks?.length) existing.tracks = edition.tracks;
      for (const source of edition.sources) {
        if (
          !existing.sources.some(
            (s) => s.providerId === source.providerId && s.externalId === source.externalId,
          )
        ) {
          existing.sources.push(source);
        }
      }
    }
  }
  return [...merged.values()];
}

const lowResolution = (url: string | null) =>
  Boolean(url && (/\/150\/|\/thumb\/|thumbnail|thumb/i.test(url) || /\bthumbnail\b/i.test(url)));

export async function resolveAlbumDetails(
  registry: ProviderRegistry,
  { artistName, albumTitle, sources = [], mbid = null, signal, onlyProviders = null }: Options,
): Promise<ResolvedAlbum> {
  // Provenance first: ask the providers that already had this album, not all.
  const exclude = onlyProviders?.length
    ? registry
        .active("albumLookup")
        .map(({ provider }) => provider.id)
        .filter((id) => !onlyProviders.includes(id))
    : undefined;
  const outcomes = await registry.queryAll(
    "albumLookup",
    (provider, ctx) =>
      provider.lookupAlbum?.(artistName, albumTitle, ctx, { sources, mbid }) ??
      Promise.resolve(null),
    { signal, exclude },
  );
  const errors: AlbumResolutionError[] = [];
  const albums: ProviderAlbum[] = [];
  const usedProviders: string[] = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      errors.push({ providerId: outcome.providerId, error: outcome.error });
      recordProviderFailure(outcome.providerId, outcome.error);
      continue;
    }
    recordProviderSuccess(outcome.providerId);
    const candidate = outcome.value;
    if (!candidate || !candidate.title) continue;
    // Same album as ANY accepted answer: one provider's odd title must not
    // exclude the others.
    if (albums.length > 0 && !albums.some((known) => isSameAlbum(candidate, known, sources))) {
      continue;
    }
    albums.push(candidate);
    usedProviders.push(outcome.providerId);
  }
  if (!albums.length) {
    return {
      album: null,
      tracks: [],
      editions: [],
      coverUrl: null,
      sources: [],
      usedProviders,
      errors,
    };
  }

  // Prefer the best tracklist, then registry priority (outcomes are sorted).
  const primary = [...albums].sort((a, b) => (b.tracks?.length ?? 0) - (a.tracks?.length ?? 0))[0]!;
  const tracks = mergeProviderTracks(albums.map((album) => album.tracks ?? []));
  const editions = mergeProviderEditions(albums.map((album) => album.editions ?? []));
  if (editions.length === 0) {
    editions.push({
      id: primary.sources[0]?.externalId ?? "standard",
      name: primary.title,
      date: primary.releaseDate,
      trackCount: primary.trackCount ?? tracks.length,
      primary: true,
      tracks,
      sources: primary.sources,
    });
  }

  let coverUrl =
    albums.find((album) => album.coverUrl && !lowResolution(album.coverUrl))?.coverUrl ??
    primary.coverUrl ??
    null;
  if (!coverUrl || lowResolution(coverUrl)) {
    const art = await registry.queryAll(
      "art",
      (provider, ctx) => provider.getArt?.(primary, ctx) ?? Promise.resolve([]),
      { signal },
    );
    for (const outcome of art) {
      if (!outcome.ok) continue;
      const front = outcome.value.find((item) => item.kind === "front");
      if (front?.url && (!coverUrl || lowResolution(coverUrl))) coverUrl = front.url;
    }
  }

  const mergedSources = new Map<string, SourceRef>();
  for (const album of albums) {
    for (const source of album.sources) {
      mergedSources.set(`${source.providerId}:${source.externalId}`, source);
    }
  }

  return {
    album: { ...primary, coverUrl: coverUrl ?? primary.coverUrl ?? null, tracks, editions },
    tracks,
    editions,
    coverUrl,
    sources: [...mergedSources.values()],
    usedProviders,
    errors,
  };
}

// One all-provider pass per album at a time in this process. A provider query
// can re-enter here (album lookup -> getAlbumByMbid -> fork resolver), so the
// guard breaks that cycle instead of recursing.
const inFlightResolutions = new Set<string>();

/** A cached track keeps its stable fork ID: the library links against it. */
export type ForkTrack = ProviderTrack & { forkId: string };

const selectedEditionKey = (albumForkId: string) => `album-edition:${albumForkId}`;

/** The edition the user pinned for this album, if any (fork_settings). */
export function readSelectedEdition(
  db: Database.Database,
  albumForkId: string,
): ProviderEdition | null {
  const row = db
    .prepare("SELECT value_json FROM fork_settings WHERE key = ?")
    .get(selectedEditionKey(albumForkId)) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    return parsed && typeof parsed === "object" ? (parsed as ProviderEdition) : null;
  } catch {
    return null;
  }
}

export function writeSelectedEdition(
  db: Database.Database,
  albumForkId: string,
  edition: ProviderEdition | null,
): void {
  const key = selectedEditionKey(albumForkId);
  if (!edition) {
    db.prepare("DELETE FROM fork_settings WHERE key = ?").run(key);
    return;
  }
  db.prepare(
    `INSERT INTO fork_settings (key, value_json, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(edition));
}

export type ForkAlbumDetails = {
  album: { forkId: string; title: string; artistName: string; primaryType: string | null } | null;
  tracks: ForkTrack[];
  editions: ProviderEdition[];
  coverUrl: string | null;
  resolved: boolean;
  usedProviders: string[];
  errors: AlbumResolutionError[];
};

type ForkTrackRow = {
  fork_id: string;
  title: string;
  track_number: number | null;
  disc_number: number | null;
  duration_ms: number | null;
  isrc: string | null;
  explicit: number | null;
  preview_url: string | null;
};

const readForkTracks = (db: Database.Database, albumForkId: string) =>
  db
    .prepare(
      "SELECT * FROM fork_tracks WHERE album_fork_id=? ORDER BY disc_number, track_number, title",
    )
    .all(albumForkId) as ForkTrackRow[];

const rowToProviderTrack = (row: ForkTrackRow): ForkTrack => ({
  forkId: row.fork_id,
  title: row.title,
  artistName: "",
  trackNumber: row.track_number,
  discNumber: row.disc_number ?? 1,
  durationMs: row.duration_ms,
  isrc: row.isrc,
  explicit: row.explicit === 1 ? true : row.explicit === 0 || row.explicit === 2 ? false : null,
  previewUrl: row.preview_url,
  sources: [],
});

/**
 * Resolve and cache an album's details from every enabled metadata provider.
 * Runs once per album (fork_albums.details_checked_at), or again with
 * `force: true`. Safe to call from both metadata and route code.
 */
export async function ensureForkAlbumDetails(
  db: Database.Database,
  albumForkId: string,
  { force = false }: { force?: boolean } = {},
): Promise<ForkAlbumDetails | null> {
  const album = db
    .prepare(
      `SELECT a.*, ar.name AS artist_name FROM fork_albums a
       JOIN fork_artists ar ON ar.fork_id = a.artist_fork_id WHERE a.fork_id=?`,
    )
    .get(albumForkId) as
    | {
        fork_id: string;
        title: string;
        artist_name: string;
        mbid: string | null;
        primary_type: string | null;
        cover_url: string | null;
        editions_json: string | null;
        details_checked_at: number | null;
      }
    | undefined;
  if (!album) return null;

  let rows = readForkTracks(db, albumForkId);
  // Retry a pass where no track got a preview (e.g. the preview provider was
  // briefly down) after a while, instead of giving up forever.
  const previewsMissing = rows.length > 0 && rows.every((row) => !row.preview_url);
  const checkedAgoMs = album.details_checked_at
    ? Date.now() - album.details_checked_at * 1000
    : Number.POSITIVE_INFINITY;
  const needsResolution =
    force ||
    rows.length === 0 ||
    album.details_checked_at == null ||
    !album.cover_url ||
    (previewsMissing && checkedAgoMs > 6 * 3600 * 1000);

  let editions: ProviderEdition[] = [];
  try {
    const parsed: unknown = JSON.parse(String(album.editions_json || "[]"));
    if (Array.isArray(parsed)) editions = parsed as ProviderEdition[];
  } catch {
    editions = [];
  }

  let resolved = false;
  let usedProviders: string[] = [];
  let errors: AlbumResolutionError[] = [];
  if (needsResolution && !inFlightResolutions.has(albumForkId)) {
    // One provider being slow or down must never hang the page. The lookup
    // keeps running in the background and caches its result when it lands.
    const resolveAndSave = (async () => {
      const [{ createProviderRegistry }, { saveAlbumTracks }] = await Promise.all([
        import("./index.ts"),
        import("./fallbackCache.ts"),
      ]);
      const refs = db
        .prepare(
          `SELECT provider_id, external_id, url FROM fork_source_refs
           WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`,
        )
        .all(albumForkId) as { provider_id: string; external_id: string; url: string | null }[];
      const registry = createProviderRegistry();
      const lookup = {
        artistName: String(album.artist_name || ""),
        albumTitle: String(album.title || ""),
        mbid: album.mbid ?? null,
        sources: refs.map((ref) => ({
          providerId: String(ref.provider_id),
          externalId: String(ref.external_id),
          url: ref.url ? String(ref.url) : null,
        })),
      };
      // Targeted refresh: only the providers that had it before; a forced
      // refresh or a targeted miss falls back to asking everyone.
      const knownProviders = [...new Set(refs.map((ref) => String(ref.provider_id)))];
      let resolution = await resolveAlbumDetails(registry, {
        ...lookup,
        onlyProviders: force ? null : knownProviders,
      });
      if (!force && resolution.album == null && knownProviders.length > 0) {
        resolution = await resolveAlbumDetails(registry, lookup);
      }
      // The cached rows are the lowest-priority "provider": a transient
      // provider failure must never drop previews, ISRCs or extra tracks.
      const cachedTracks = rows.map(rowToProviderTrack);
      const mergedTracks = mergeProviderTracks([resolution.tracks, cachedTracks]);
      if (mergedTracks.length > 0) saveAlbumTracks(db, albumForkId, mergedTracks);
      // Cache the provider refs we matched on, so the next lookup starts from them.
      const insertRef = db.prepare(
        `INSERT OR IGNORE INTO fork_source_refs (entity_kind, entity_fork_id, provider_id, external_id, url)
         VALUES ('album', ?, ?, ?, ?)`,
      );
      for (const source of resolution.sources) {
        insertRef.run(albumForkId, source.providerId, source.externalId, source.url ?? null);
      }
      const editionsToSave = resolution.editions.length > 0 ? resolution.editions : editions;
      // A transient failure (every provider errored) must be retried next load.
      const markChecked = resolution.usedProviders.length > 0 || resolution.tracks.length > 0;
      db.prepare(
        `UPDATE fork_albums SET
           cover_url = COALESCE(?, cover_url),
           track_count = CASE WHEN ? > 0 THEN ? ELSE track_count END,
           editions_json = ?,
           details_checked_at = CASE WHEN ? THEN unixepoch() ELSE details_checked_at END
         WHERE fork_id=?`,
      ).run(
        resolution.coverUrl,
        resolution.tracks.length,
        resolution.tracks.length,
        JSON.stringify(editionsToSave),
        markChecked ? 1 : 0,
        albumForkId,
      );
      return resolution;
    })()
      .catch((error: unknown) => {
        errors = [
          { providerId: "resolver", error: error instanceof Error ? error.message : String(error) },
        ];
        return null;
      })
      .finally(() => inFlightResolutions.delete(albumForkId));
    inFlightResolutions.add(albumForkId);

    const timeout = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 20_000);
      timer.unref?.();
    });
    const resolution = await Promise.race([resolveAndSave, timeout]);
    resolved = true;
    if (resolution) {
      usedProviders = resolution.usedProviders;
      errors = resolution.errors;
      if (resolution.editions.length > 0) editions = resolution.editions;
    }
    rows = readForkTracks(db, albumForkId);
  }

  const fresh = db
    .prepare("SELECT cover_url FROM fork_albums WHERE fork_id=?")
    .get(albumForkId) as { cover_url: string | null } | undefined;
  return {
    album: {
      forkId: albumForkId,
      title: album.title,
      artistName: album.artist_name,
      primaryType: album.primary_type,
    },
    tracks: rows.map(rowToProviderTrack),
    editions,
    coverUrl: fresh?.cover_url ?? album.cover_url,
    resolved,
    usedProviders,
    errors,
  };
}
