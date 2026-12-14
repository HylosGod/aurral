// Last.fm genres (API key). Mirrors Beets' `lastgenre` plugin: album tags
// first, artist tags as the fallback, filtered against a whitelist (Aurral's
// own MusicBrainz genre list by default, like lastgenre's canonical list),
// weight threshold and count.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createPacedClient, field, listOf, numberOf, textOf, type FetchFn } from "../http.ts";
import type { MetadataProvider, ProviderContext } from "../types.ts";
import { ProviderNotConfiguredError } from "../types.ts";

export type LastGenreOptions = {
  count: number;
  minWeight: number;
  canonical: boolean;
  source: "album" | "artist" | "track";
};

const GENRE_FILE = fileURLToPath(
  new URL("../../../services/musicbrainzGenres.txt", import.meta.url),
);
let whitelist: Set<string> | null = null;

export function genreWhitelist(file = GENRE_FILE) {
  if (whitelist && file === GENRE_FILE) return whitelist;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const set = new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean),
  );
  if (file === GENRE_FILE) whitelist = set;
  return set;
}

export function pickGenres(
  tags: unknown[],
  options: { count: number; minWeight: number; allowed: Set<string> | null },
) {
  const names = tags
    .map((tag) => ({
      name: (textOf(field(tag, "name")) ?? "").toLowerCase(),
      weight: numberOf(field(tag, "count")) ?? 0,
    }))
    .filter((tag) => tag.name && tag.weight >= options.minWeight)
    .filter(
      (tag) => !options.allowed || options.allowed.size === 0 || options.allowed.has(tag.name),
    )
    .map((tag) => tag.name);
  return [...new Set(names)].slice(0, options.count);
}

export function createLastfmProvider({
  fetchFn,
  allowed,
}: { fetchFn?: FetchFn; allowed?: Set<string> } = {}): MetadataProvider {
  const client = createPacedClient({ name: "Last.fm", minIntervalMs: 250, fetchFn });
  const call = (ctx: ProviderContext, params: Record<string, string>) => {
    const apiKey = ctx.settings.credentials.apiKey?.trim();
    if (!apiKey) throw new ProviderNotConfiguredError("lastfm", ["apiKey"]);
    const query = new URLSearchParams({
      ...params,
      api_key: apiKey,
      format: "json",
      autocorrect: "1",
    });
    return client.json(`https://ws.audioscrobbler.com/2.0/?${query}`, {
      signal: ctx.signal,
      cacheKey: JSON.stringify(params),
    });
  };
  return {
    id: "lastfm",
    displayName: "Last.fm genres",
    description: "Genre tags from Last.fm, normalized like Beets' lastgenre.",
    capabilities: ["genres"],
    requiredCredentials: [
      {
        key: "apiKey",
        label: "API key",
        kind: "apiKey",
        secret: true,
        helpUrl: "https://www.last.fm/api/account/create",
      },
    ],
    defaults: { enabled: false, priority: 60 },
    beetsPlugins: ["lastgenre"],

    async getGenres(artistName, albumTitle, ctx) {
      const options = {
        count: numberOf(ctx.settings.options.count) ?? 3,
        minWeight: numberOf(ctx.settings.options.minWeight) ?? 10,
        allowed: ctx.settings.options.canonical === false ? null : (allowed ?? genreWhitelist()),
      };
      if (albumTitle && ctx.settings.options.source !== "artist") {
        const album = await call(ctx, {
          method: "album.gettoptags",
          artist: artistName,
          album: albumTitle,
        });
        const genres = pickGenres(listOf(field(field(album, "toptags"), "tag")), options);
        if (genres.length) return genres;
      }
      const artist = await call(ctx, { method: "artist.gettoptags", artist: artistName });
      return pickGenres(listOf(field(field(artist, "toptags"), "tag")), options);
    },
  };
}

export const lastfmProvider = createLastfmProvider();
