// Lyrics from LRCLIB with synced and plain kept apart (LRCLIB returns both).
// Mirrors Beets' `lyrics` plugin (whose sources are lrclib, genius, tekstowo,
// google); Genius needs a token and runs inside Beets jobs via the overlay.

import { createPacedClient, field, textOf, type FetchFn } from "../http.ts";
import type { MetadataProvider } from "../types.ts";

export function createLyricsProvider({ fetchFn }: { fetchFn?: FetchFn } = {}): MetadataProvider {
  const client = createPacedClient({
    name: "LRCLIB",
    minIntervalMs: 200,
    fetchFn,
    ttlMs: 24 * 3600_000,
  });
  return {
    id: "lyrics",
    displayName: "Lyrics (LRCLIB)",
    description: "Synced and plain lyrics from LRCLIB. Genius can be added with a token.",
    capabilities: ["lyrics"],
    requiredCredentials: [],
    defaults: { enabled: true, priority: 50 },
    beetsPlugins: ["lyrics"],

    async getLyrics(track, ctx) {
      const params = new URLSearchParams({
        artist_name: track.artistName.trim(),
        track_name: track.title.trim(),
      });
      if (track.albumTitle?.trim()) params.set("album_name", track.albumTitle.trim());
      if (track.durationMs && track.durationMs > 0)
        params.set("duration", String(Math.round(track.durationMs / 1000)));
      if (!params.get("artist_name") || !params.get("track_name")) return null;
      const data = await client.json(`https://lrclib.net/api/get?${params}`, {
        signal: ctx.signal,
        emptyOn: [404],
      });
      if (!data || field(data, "instrumental") === true) return null;
      const plain = textOf(field(data, "plainLyrics"));
      const synced = textOf(field(data, "syncedLyrics"));
      if (!plain && !synced) return null;
      return {
        plain,
        synced,
        sources: [
          {
            providerId: "lyrics",
            externalId: String(field(data, "id") ?? `${track.artistName} - ${track.title}`),
            url: "https://lrclib.net",
          },
        ],
      };
    },
  };
}

export const lyricsProvider = createLyricsProvider();
