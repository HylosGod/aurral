// Last-resort catalog search through the fork's metadata providers. When
// Aurral's own catalog has nothing for a query, ask the enabled providers for
// the artist, resolve their catalog into fork.db, and let the normal search
// read the cached rows back. Never used for ordinary searches.

import { getNormalizedText } from "../../services/providers/metadataRanking.ts";
import { getForkDb } from "../db/forkDb.ts";
import { resolveProviderCatalog } from "../metadata/fallback.ts";
import { createProviderRegistry } from "../metadata/index.ts";
import type { ProviderArtist } from "../metadata/types.ts";

const FALLBACK_TIMEOUT_MS = 8000;

const boundedSignal = (signal: AbortSignal | undefined) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(FALLBACK_TIMEOUT_MS)])
    : AbortSignal.timeout(FALLBACK_TIMEOUT_MS);

const overlap = (artist: ProviderArtist, tokens: string[]) => {
  const name = getNormalizedText(artist.name);
  return tokens.filter((token) => name.includes(token)).length;
};

/** Cache a provider catalog for the best artist in the query. Returns the artist when it found releases. */
export async function cacheProviderCatalogForQuery(
  query: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const bounded = boundedSignal(signal);
  const registry = createProviderRegistry();
  const outcomes = await registry.queryAll(
    "artistSearch",
    (provider, ctx) => provider.searchArtists?.(trimmed, ctx) ?? Promise.resolve([]),
    { signal: bounded, timeoutMs: FALLBACK_TIMEOUT_MS },
  );
  const artists = outcomes.flatMap((outcome) => (outcome.ok ? outcome.value : []));
  const tokens = getNormalizedText(trimmed).split(/\s+/).filter(Boolean);
  const [artist] = artists.sort((left, right) => overlap(right, tokens) - overlap(left, tokens));
  if (!artist) return null;
  const catalog = await resolveProviderCatalog(registry, {
    artistName: artist.name,
    artistMbid: artist.mbid ?? null,
    cacheDb: getForkDb(),
    signal: bounded,
  });
  return catalog.albums.length > 0 ? artist.name : null;
}
