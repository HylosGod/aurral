// Discogs provider (token). Mirrors Beets' `discogs` plugin.
// API: https://api.discogs.com  — auth header: `Authorization: Discogs token=<token>`.
// Rate limit: 60 req/min authenticated, so the client spaces calls 1.1 s apart.

import {
  createPacedClient,
  field,
  listOf,
  looseName,
  numberOf,
  textOf,
  type FetchFn,
  type PacedClient,
} from "../http.ts";
import type {
  AlbumLookupHints,
  MetadataProvider,
  ProviderAlbum,
  ProviderArt,
  ProviderArtist,
  ProviderContext,
  ProviderTrack,
} from "../types.ts";
import { ProviderNotConfiguredError } from "../types.ts";

export type DiscogsOptions = { preferMasters: boolean; includeUnofficial: boolean };

const API = "https://api.discogs.com";
export const DISCOGS_PROVIDER_ID = "discogs";

const ref = (kind: string, id: unknown) => ({
  providerId: DISCOGS_PROVIDER_ID,
  externalId: `${kind}:${String(id)}`,
  url: `https://www.discogs.com/${kind}/${String(id)}`,
});

/** Discogs appends " (2)" to disambiguate artist names; drop it for display/matching. */
const artistName = (value: unknown) => (textOf(value) ?? "").replace(/\s+\(\d+\)$/, "");

const splitTitle = (title: string) => {
  const index = title.indexOf(" - ");
  return index > 0
    ? { artist: artistName(title.slice(0, index)), title: title.slice(index + 3) }
    : { artist: "", title };
};

const durationMs = (value: unknown) => {
  const text = textOf(value);
  if (!text) return null;
  const seconds = text
    .split(":")
    .map(Number)
    .reduce((total, part) => total * 60 + part, 0);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
};

/** "1-01" -> disc 1 track 1, "A3"/"B1" -> side letter becomes the disc, else the index. */
const parsePosition = (value: unknown, index: number) => {
  const position = (textOf(value) ?? "").trim();
  const cd = position.match(/^(\d+)-(\d+)$/);
  if (cd) return { disc: Number(cd[1]), track: Number(cd[2]) };
  const side = position.match(/^([A-Za-z]+)(\d+)$/);
  if (side) {
    const disc = side[1]
      .toUpperCase()
      .split("")
      .reduce((total, letter) => total * 26 + (letter.charCodeAt(0) - 64), 0);
    return { disc, track: Number(side[2]) };
  }
  const numeric = position.match(/(\d+)/);
  return { disc: 1, track: numeric ? Number(numeric[1]) : index + 1 };
};

export function createDiscogsProvider({ fetchFn }: { fetchFn?: FetchFn } = {}): MetadataProvider {
  const client: PacedClient = createPacedClient({ name: "Discogs", minIntervalMs: 1100, fetchFn });
  const get = (path: string, ctx: ProviderContext, query: Record<string, string> = {}) => {
    const token = ctx.settings.credentials.token?.trim();
    if (!token) throw new ProviderNotConfiguredError(DISCOGS_PROVIDER_ID, ["token"]);
    const url = `${API}${path}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ""}`;
    return client.json(url, {
      headers: { Authorization: `Discogs token=${token}` },
      signal: ctx.signal,
      cacheKey: url,
    });
  };
  const options = (ctx: ProviderContext): DiscogsOptions => ({
    preferMasters: ctx.settings.options.preferMasters !== false,
    includeUnofficial: ctx.settings.options.includeUnofficial === true,
  });
  const search = async (ctx: ProviderContext, query: Record<string, string>) =>
    listOf(field(await get("/database/search", ctx, { per_page: "10", ...query }), "results"));

  const albumFromResult = (result: unknown, fallbackArtist: string): ProviderAlbum => {
    const split = splitTitle(textOf(field(result, "title")) ?? "");
    const kind = textOf(field(result, "type")) === "master" ? "master" : "release";
    return {
      title: split.title,
      artistName: split.artist || fallbackArtist,
      primaryType: listOf(field(result, "format")).some((format) => /single/i.test(String(format)))
        ? "single"
        : "album",
      releaseDate: textOf(field(result, "year")),
      coverUrl: textOf(field(result, "cover_image")),
      mbid: null,
      trackCount: null,
      sources: [ref(kind, field(result, "id"))],
    };
  };

  async function lookupAlbum(
    name: string,
    albumTitle: string,
    ctx: ProviderContext,
    hints?: AlbumLookupHints,
  ) {
    // A cached ref (master:886615) is exact; searching is only the fallback.
    const known = hints?.sources?.find(
      (source) =>
        source.providerId === DISCOGS_PROVIDER_ID && /^(master|release):\d+$/.test(source.externalId),
    );
    let results: unknown[] = [];
    let base: ProviderAlbum | null = null;
    let kind = "";
    let rawId = "";
    if (known) {
      [kind, rawId] = known.externalId.split(":");
    } else {
      const type = options(ctx).preferMasters ? "master" : "release";
      results = await search(ctx, { type, artist: name, release_title: albumTitle });
      if (!results.length) return null;
      base = albumFromResult(results[0], name);
      [kind, rawId] = (base.sources[0]?.externalId ?? "").split(":");
    }
    const detail = rawId
      ? await get(`/${kind === "master" ? "masters" : "releases"}/${rawId}`, ctx).catch(() => null)
      : null;
    if (detail) {
      const title = textOf(field(detail, "title")) ?? albumTitle;
      const artistFallback = textOf(field(listOf(field(detail, "artists"))[0], "name")) ?? name;
      base ??= {
        title,
        artistName: artistFallback,
        primaryType: /single|ep/i.test(textOf(field(detail, "format")) ?? "") ? "single" : "album",
        releaseDate: textOf(field(detail, "year")),
        coverUrl: textOf(field(listOf(field(detail, "images"))[0], "uri")),
        mbid: null,
        trackCount: null,
        sources: [ref(kind, rawId)],
      };
    }
    if (!base) return null;
    const list = listOf(field(detail, "tracklist")).filter(
      (track) => (textOf(field(track, "type_")) ?? "track") === "track" && textOf(field(track, "title")),
    );
    const tracks: ProviderTrack[] = list.map((track, index) => {
      const { disc, track: trackNumber } = parsePosition(field(track, "position"), index);
      return {
        title: textOf(field(track, "title")) ?? "",
        artistName: textOf(field(field(track, "artists"), "name")) || name,
        durationMs: durationMs(field(track, "duration")),
        trackNumber,
        discNumber: disc,
        sources: [ref(kind, rawId)],
      };
    });
    const cover = textOf(field(listOf(field(detail, "images"))[0], "uri"));
    return {
      ...base,
      coverUrl: cover ?? base.coverUrl,
      trackCount: tracks.length || base.trackCount,
      tracks,
      editions: results.map((result, index) => {
        const candidate = albumFromResult(result, name);
        return {
          id: candidate.sources[0]?.externalId ?? `discogs:${index}`,
          name: candidate.title,
          date: candidate.releaseDate,
          trackCount: candidate.trackCount,
          primary: index === 0,
          sources: candidate.sources,
        };
      }),
    };
  }

  return {
    id: DISCOGS_PROVIDER_ID,
    displayName: "Discogs",
    description:
      "Community release database. Strong for mixtapes, vinyl, and small-label releases.",
    capabilities: [
      "artistSearch",
      "artistCatalog",
      "artistBio",
      "albumLookup",
      "trackLookup",
      "art",
      "genres",
    ],
    requiredCredentials: [
      {
        key: "token",
        label: "Personal access token",
        kind: "token",
        secret: true,
        helpUrl: "https://www.discogs.com/settings/developers",
      },
    ],
    defaults: { enabled: false, priority: 30 },
    beetsPlugins: ["discogs"],

    async searchArtists(query, ctx) {
      const results = await search(ctx, { type: "artist", q: query });
      return results.map((result): ProviderArtist => ({
        name: artistName(field(result, "title")),
        mbid: null,
        imageUrl: textOf(field(result, "cover_image")),
        sources: [ref("artist", field(result, "id"))],
      }));
    },

    async getArtistCatalog(artist, ctx) {
      const source = artist.sources.find(
        (entry) =>
          entry.providerId === DISCOGS_PROVIDER_ID && entry.externalId.startsWith("artist:"),
      );
      const id =
        source?.externalId.slice("artist:".length) ??
        textOf(field((await search(ctx, { type: "artist", q: artist.name }))[0], "id"));
      if (!id) return [];
      const page = await get(`/artists/${encodeURIComponent(id)}/releases`, ctx, {
        sort: "year",
        sort_order: "asc",
        per_page: "100",
      });
      const { preferMasters, includeUnofficial } = options(ctx);
      return listOf(field(page, "releases"))
        .filter((release) => textOf(field(release, "role")) === "Main")
        .filter(
          (release) =>
            !preferMasters ||
            textOf(field(release, "type")) === "master" ||
            !field(release, "main_release"),
        )
        .filter(
          (release) =>
            includeUnofficial || !/unofficial/i.test(textOf(field(release, "format")) ?? ""),
        )
        .map((release): ProviderAlbum => {
          const kind = textOf(field(release, "type")) === "master" ? "master" : "release";
          return {
            title: textOf(field(release, "title")) ?? "",
            artistName: artistName(field(release, "artist")) || artist.name,
            primaryType: /single/i.test(textOf(field(release, "format")) ?? "")
              ? "single"
              : "album",
            releaseDate: textOf(field(release, "year")),
            coverUrl: textOf(field(release, "thumb")),
            mbid: null,
            sources: [ref(kind, field(release, "id"))],
          };
        });
    },

    async getArtistBio(artist, ctx) {
      const source = artist.sources.find(
        (entry) =>
          entry.providerId === DISCOGS_PROVIDER_ID && entry.externalId.startsWith("artist:"),
      );
      const id =
        source?.externalId.slice("artist:".length) ??
        textOf(field((await search(ctx, { type: "artist", q: artist.name }))[0], "id"));
      if (!id) return null;
      const data = await get(`/artists/${encodeURIComponent(id)}`, ctx);
      return textOf(field(data, "profile"));
    },

    lookupAlbum,

    async lookupTrack(name, trackTitle, ctx) {
      const results = await search(ctx, { type: "release", artist: name, track: trackTitle });
      const first = results[0];
      if (!first) return [];
      const release = await get(`/releases/${String(field(first, "id"))}`, ctx);
      const wanted = looseName(trackTitle);
      return listOf(field(release, "tracklist"))
        .filter((track) => looseName(textOf(field(track, "title")) ?? "") === wanted)
        .map((track): ProviderTrack => ({
          title: textOf(field(track, "title")) ?? trackTitle,
          artistName: name,
          albumTitle: textOf(field(release, "title")),
          durationMs: durationMs(field(track, "duration")),
          trackNumber: numberOf(field(track, "position")),
          mbid: null,
          sources: [ref("release", field(release, "id"))],
        }));
    },

    async getArt(album, ctx) {
      const source = album.sources.find((entry) => entry.providerId === DISCOGS_PROVIDER_ID);
      const found = source ? null : await lookupAlbum(album.artistName, album.title, ctx);
      const target = source ?? found?.sources[0];
      if (!target) return [];
      const [kind, id] = target.externalId.split(":");
      const data = await get(`/${kind === "master" ? "masters" : "releases"}/${id}`, ctx);
      return listOf(field(data, "images")).flatMap((image): ProviderArt[] => {
        const url = textOf(field(image, "uri"));
        return url
          ? [
              {
                url,
                kind: textOf(field(image, "type")) === "primary" ? "front" : "other",
                sources: [target],
              },
            ]
          : [];
      });
    },

    async getGenres(name, albumTitle, ctx) {
      const results = albumTitle
        ? await search(ctx, { type: "master", artist: name, release_title: albumTitle })
        : await search(ctx, { type: "master", artist: name });
      const first = results[0];
      if (!first) return [];
      return [
        ...new Set(
          [...listOf(field(first, "genre")), ...listOf(field(first, "style"))].flatMap(
            (value) => textOf(value) ?? [],
          ),
        ),
      ];
    },
  };
}

export const discogsProvider = createDiscogsProvider();
