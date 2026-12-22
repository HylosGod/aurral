// Catalog fallback rule. Two distinct failure modes from the fork plan:
//
//  1. EMPTY CATALOG: MusicBrainz has the artist but 0 albums/recordings.
//     Test case: "Sticky Fingerz" (MB b631622d-209b-40e8-9fe1-f5a8bcf70d6c),
//     songs "I Am Money" and "Get It Up" (believed to be on the same album).
//  2. MISSING ARTIST: MusicBrainz has no artist at all.
//     Test case: "Crime Affiliates" (on Deezer with 1 album).
//
// In both cases, query the other ENABLED metadata providers (registry order).
// Soulseek is download-only and is never consulted here.

import type Database from "better-sqlite3";
import { loadCatalog, saveCatalog } from "./fallbackCache.ts";
import { recordProviderFailure, recordProviderSuccess } from "./providerHealth.ts";
import type { ProviderRegistry } from "./registry.ts";
import { artistKey, errorMessage, mergeByPriority, mergeKey } from "./registry.ts";
import { MUSICBRAINZ_PROVIDER_ID } from "./providers/musicbrainz.ts";
import type { ProviderAlbum, ProviderArtist, SourceRef } from "./types.ts";

type ProviderError = { providerId: string; error: string };

export type CatalogResolution = {
  artist: ProviderArtist | null;
  albums: ProviderAlbum[];
  /** Which failure mode triggered fallback, if any. */
  fallback: "none" | "emptyCatalog" | "missingArtist";
  /** Providers that returned data, in priority order. */
  usedProviders: string[];
  errors: ProviderError[];
  /** True when served from fork.db without provider calls. */
  cached?: boolean;
};

type Options = {
  signal?: AbortSignal;
  /** fork.db: fallback results are cached there and served warm. */
  cacheDb?: Database.Database | null;
  /** Default 7 days. */
  cacheMaxAgeSeconds?: number;
  /** Skip the warm cache and re-query providers. */
  refresh?: boolean;
};

const WEEK = 7 * 24 * 3600;

function fromCache(artistName: string, options: Options): CatalogResolution | null {
  if (!options.cacheDb || options.refresh) return null;
  const cached = loadCatalog(options.cacheDb, artistName, options.cacheMaxAgeSeconds ?? WEEK);
  if (!cached) return null;
  const used = new Set(
    cached.albums.flatMap((album) => album.sources.map((source) => source.providerId)),
  );
  return {
    artist: cached.artist,
    albums: cached.albums,
    fallback: cached.fallback,
    usedProviders: [...used],
    errors: [],
    cached: true,
  };
}

const sameName = (a: string, b: string) => mergeKey(a) === mergeKey(b);
const EXCLUDE_MB = [MUSICBRAINZ_PROVIDER_ID];

/** Step 1: ask MusicBrainz (Aurral's own catalogue) for the artist and its albums. */
async function fromMusicBrainz(
  registry: ProviderRegistry,
  artistName: string,
  { signal }: Options,
  errors: ProviderError[],
) {
  const mb = registry.get(MUSICBRAINZ_PROVIDER_ID);
  if (!mb?.searchArtists || !mb.getArtistCatalog) return { artist: null, albums: [] };
  const settings = registry.settingsFor(mb);
  if (!settings.enabled) return { artist: null, albums: [] };
  try {
    const found = await mb.searchArtists(artistName, { settings, signal });
    const artist = found.find((candidate) => sameName(candidate.name, artistName)) ?? null;
    const albums = artist ? await mb.getArtistCatalog(artist, { settings, signal }) : [];
    return { artist, albums };
  } catch (error) {
    errors.push({ providerId: MUSICBRAINZ_PROVIDER_ID, error: errorMessage(error) });
    return { artist: null, albums: [] };
  }
}

/** Step 2: find the same artist on the other enabled providers and merge (MB identity wins). */
async function findArtistElsewhere(
  registry: ProviderRegistry,
  artistName: string,
  mbArtist: ProviderArtist | null,
  { signal }: Options,
  errors: ProviderError[],
) {
  const outcomes = await registry.queryAll(
    "artistSearch",
    (provider, ctx) => provider.searchArtists?.(artistName, ctx) ?? Promise.resolve([]),
    { signal, exclude: EXCLUDE_MB },
  );
  const candidates = outcomes.flatMap((outcome) => {
    if (!outcome.ok) errors.push({ providerId: outcome.providerId, error: outcome.error });
    return outcome.ok ? outcome.value.filter((artist) => sameName(artist.name, artistName)) : [];
  });
  const keyOf = mbArtist ? (artist: ProviderArtist) => mergeKey(artist.name) : artistKey;
  const [merged] = mergeByPriority([mbArtist ? [mbArtist] : [], candidates], keyOf);
  return merged ?? null;
}

/** Step 3: pull the catalog from every enabled provider that knows the artist. */
async function catalogElsewhere(
  registry: ProviderRegistry,
  artist: ProviderArtist,
  { signal }: Options,
  errors: ProviderError[],
) {
  const outcomes = await registry.queryAll(
    "artistCatalog",
    (provider, ctx) => provider.getArtistCatalog?.(artist, ctx) ?? Promise.resolve([]),
    { signal, exclude: EXCLUDE_MB },
  );
  const usedProviders: string[] = [];
  const lists = outcomes.flatMap((outcome) => {
    if (!outcome.ok) {
      errors.push({ providerId: outcome.providerId, error: outcome.error });
      recordProviderFailure(outcome.providerId, outcome.error);
      return [];
    }
    recordProviderSuccess(outcome.providerId);
    if (outcome.value.length) usedProviders.push(outcome.providerId);
    return [outcome.value];
  });
  const albums = mergeByPriority(lists, (album) =>
    mergeKey(album.artistName, album.title, album.primaryType),
  );
  return { albums, usedProviders };
}

/**
 * Provider catalogue for an artist MusicBrainz already covers. The discovery
 * artist page and the full-discography list merge these in, so a release only
 * Deezer/Discogs/Spotify knows is not a blind spot. Results are cached in
 * fork.db, but the warm-cache shortcut is disabled for them: the MB catalogue
 * stays the authority for the normal artist flow.
 */
const PROVIDER_CATALOG_TTL_MS = 24 * 3600 * 1000;

export async function resolveProviderCatalog(
  registry: ProviderRegistry,
  {
    artistName,
    artistMbid = null,
    cacheDb = null,
    signal,
  }: {
    artistName: string;
    artistMbid?: string | null;
    cacheDb?: Database.Database | null;
    signal?: AbortSignal;
  },
): Promise<{
  forkId: string;
  albums: ProviderAlbum[];
  usedProviders: string[];
  errors: ProviderError[];
  cached?: boolean;
}> {
  const cacheKey = mergeKey(artistName);
  const saveRows = async (artist: ProviderArtist, albums: ProviderAlbum[]) => {
    if (!cacheDb || albums.length === 0) {
      const { artistForkId } = await import("./fallbackCache.ts");
      return artistForkId(artist.name);
    }
    const forkId = saveCatalog(cacheDb, artist, albums, artistMbid ? "emptyCatalog" : "missingArtist");
    // Never let this cache short-circuit resolveArtistCatalog's MB-first flow.
    cacheDb
      .prepare("UPDATE fork_artists SET refreshed_at = 0 WHERE fork_id = ? AND refreshed_at != 0")
      .run(forkId);
    return forkId;
  };
  if (cacheDb) {
    const { readProviderCache } = await import("./providerCache.ts");
    const cached = readProviderCache<ProviderAlbum[]>(cacheDb, "artistCatalog", cacheKey, {
      ttlMs: PROVIDER_CATALOG_TTL_MS,
    });
    if (cached?.fresh) {
      const artist: ProviderArtist = {
        name: artistName,
        mbid: artistMbid,
        sources: cached.sources,
      };
      return {
        forkId: await saveRows(artist, cached.value),
        albums: cached.value,
        usedProviders: [...new Set(cached.sources.map((source) => source.providerId))],
        errors: [],
        cached: true,
      };
    }
  }
  const errors: ProviderError[] = [];
  const mbArtist: ProviderArtist = {
    name: artistName,
    mbid: artistMbid,
    sources: artistMbid
      ? [
          {
            providerId: MUSICBRAINZ_PROVIDER_ID,
            externalId: artistMbid,
            url: `https://musicbrainz.org/artist/${artistMbid}`,
          },
        ]
      : [],
  };
  const artist = (await findArtistElsewhere(registry, artistName, mbArtist, { signal }, errors)) ?? mbArtist;
  const { albums, usedProviders } = await catalogElsewhere(registry, artist, { signal }, errors);
  const forkId = await saveRows(artist, albums);
  if (cacheDb && albums.length > 0) {
    const { writeProviderCache } = await import("./providerCache.ts");
    // Provenance: every provider that supplied any part of this pool.
    const sources = new Map<string, SourceRef>();
    for (const entry of [...artist.sources, ...albums.flatMap((album) => album.sources)]) {
      sources.set(`${entry.providerId}:${entry.externalId}`, entry);
    }
    writeProviderCache(cacheDb, "artistCatalog", cacheKey, albums, [...sources.values()]);
  }
  return { forkId, albums, usedProviders, errors };
}

export async function resolveArtistCatalog(
  registry: ProviderRegistry,
  artistName: string,
  options: Options = {},
): Promise<CatalogResolution> {
  const warm = fromCache(artistName, options);
  if (warm) return warm;
  const errors: ProviderError[] = [];
  const mb = await fromMusicBrainz(registry, artistName, options, errors);
  if (mb.artist && mb.albums.length > 0) {
    return { ...mb, fallback: "none", usedProviders: [MUSICBRAINZ_PROVIDER_ID], errors };
  }

  const fallback = mb.artist ? "emptyCatalog" : "missingArtist";
  const artist = await findArtistElsewhere(registry, artistName, mb.artist, options, errors);
  if (!artist) return { artist: null, albums: [], fallback, usedProviders: [], errors };

  const { albums, usedProviders } = await catalogElsewhere(registry, artist, options, errors);
  // Persist so the next load is warm (0 provider calls). Only when something was found.
  if (options.cacheDb && albums.length > 0) saveCatalog(options.cacheDb, artist, albums, fallback);
  return {
    artist,
    albums,
    fallback,
    usedProviders: mb.artist ? [MUSICBRAINZ_PROVIDER_ID, ...usedProviders] : usedProviders,
    errors,
  };
}
