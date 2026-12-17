// Spotify provider (client id + secret, client-credentials flow). Mirrors Beets' `spotify` plugin.
// Token: POST https://accounts.spotify.com/api/token (grant_type=client_credentials),
// cached until shortly before it expires. Metadata lookup only, no audio.

import { createPacedClient, field, listOf, numberOf, textOf, type FetchFn } from "../http.ts";
import type {
  AlbumLookupHints,
  MetadataProvider,
  ProviderAlbum,
  ProviderArtist,
  ProviderContext,
  ProviderTrack,
} from "../types.ts";
import { ProviderNotConfiguredError } from "../types.ts";

export const SPOTIFY_PROVIDER_ID = "spotify";
const API = "https://api.spotify.com/v1";

const ref = (kind: string, id: unknown) => ({
  providerId: SPOTIFY_PROVIDER_ID,
  externalId: `${kind}:${String(id)}`,
  url: `https://open.spotify.com/${kind}/${String(id)}`,
});

const firstImage = (value: unknown) => textOf(field(listOf(field(value, "images"))[0], "url"));

const quote = (value: string) => value.replace(/"/g, "");

export function createSpotifyProvider({ fetchFn }: { fetchFn?: FetchFn } = {}): MetadataProvider {
  const client = createPacedClient({ name: "Spotify", minIntervalMs: 150, fetchFn });
  const tokenClient = createPacedClient({
    name: "Spotify accounts",
    minIntervalMs: 500,
    fetchFn,
    ttlMs: 0,
  });
  let token: { value: string; expiresAt: number; owner: string } | null = null;

  async function accessToken(ctx: ProviderContext) {
    const id = ctx.settings.credentials.clientId?.trim();
    const secret = ctx.settings.credentials.clientSecret?.trim();
    const missing = [!id && "clientId", !secret && "clientSecret"].filter(
      (value): value is string => Boolean(value),
    );
    if (missing.length) throw new ProviderNotConfiguredError(SPOTIFY_PROVIDER_ID, missing);
    if (token && token.owner === id && token.expiresAt > Date.now() + 30_000) return token.value;
    const data = await tokenClient.json("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: ctx.signal,
      cacheKey: null,
    });
    const value = textOf(field(data, "access_token"));
    if (!value) throw new Error("Spotify did not return an access token.");
    token = {
      value,
      owner: id ?? "",
      expiresAt: Date.now() + (numberOf(field(data, "expires_in")) ?? 3600) * 1000,
    };
    return value;
  }

  async function get(path: string, ctx: ProviderContext, query: Record<string, string> = {}) {
    const url = `${API}${path}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ""}`;
    return client.json(url, {
      headers: { Authorization: `Bearer ${await accessToken(ctx)}` },
      signal: ctx.signal,
      cacheKey: url,
    });
  }

  const album = (item: unknown, fallbackArtist: string): ProviderAlbum => ({
    title: textOf(field(item, "name")) ?? "",
    artistName: textOf(field(listOf(field(item, "artists"))[0], "name")) ?? fallbackArtist,
    primaryType: textOf(field(item, "album_type")),
    releaseDate: textOf(field(item, "release_date")),
    coverUrl: firstImage(item),
    mbid: null,
    trackCount: numberOf(field(item, "total_tracks")),
    sources: [ref("album", field(item, "id"))],
  });

  const track = (item: unknown, fallbackArtist: string): ProviderTrack => ({
    title: textOf(field(item, "name")) ?? "",
    artistName: textOf(field(listOf(field(item, "artists"))[0], "name")) ?? fallbackArtist,
    albumTitle: textOf(field(field(item, "album"), "name")),
    durationMs: numberOf(field(item, "duration_ms")),
    trackNumber: numberOf(field(item, "track_number")),
    isrc: textOf(field(field(item, "external_ids"), "isrc")),
    mbid: null,
    explicit:
      typeof field(item, "explicit") === "boolean" ? field(item, "explicit") === true : null,
    previewUrl: textOf(field(item, "preview_url")),
    sources: [ref("track", field(item, "id"))],
  });

  async function lookupAlbum(
    artistName: string,
    albumTitle: string,
    ctx: ProviderContext,
    hints?: AlbumLookupHints,
  ) {
    // A cached ref (album:...) is exact; searching is only the fallback.
    const known = hints?.sources?.find(
      (source) =>
        source.providerId === SPOTIFY_PROVIDER_ID && source.externalId.startsWith("album:"),
    );
    let candidates: unknown[] = [];
    if (!known) {
      const data = await get("/search", ctx, {
        type: "album",
        limit: "10",
        q: `album:"${quote(albumTitle)}" artist:"${quote(artistName)}"`,
      });
      candidates = listOf(field(field(data, "albums"), "items"));
    }
    const id = known ? known.externalId.slice("album:".length) : textOf(field(candidates[0], "id"));
    if (!id) return null;
    let detail: unknown = candidates[0];
    let trackItems: unknown[] = [];
    if (id) {
      const safeId = encodeURIComponent(id);
      detail = await get(`/albums/${safeId}`, ctx).catch(() => candidates[0]);
      const page = await get(`/albums/${safeId}/tracks`, ctx, { limit: "100" }).catch(() => null);
      trackItems = listOf(field(page, "items"));
    }
    return {
      ...album(detail, artistName),
      tracks: trackItems.map((item) => track(item, artistName)),
      editions: candidates.map((item, index) => {
        const source = ref("album", field(item, "id"));
        return {
          id: source.externalId,
          name: textOf(field(item, "name")) ?? albumTitle,
          date: textOf(field(item, "release_date")),
          trackCount: numberOf(field(item, "total_tracks")),
          primary: index === 0,
          sources: [source],
        };
      }),
    };
  }

  return {
    id: SPOTIFY_PROVIDER_ID,
    displayName: "Spotify",
    description: "Spotify catalogue metadata (search, albums, explicit flags, ISRCs).",
    capabilities: ["artistSearch", "artistCatalog", "albumLookup", "trackLookup", "art"],
    requiredCredentials: [
      {
        key: "clientId",
        label: "Client ID",
        kind: "clientId",
        secret: false,
        helpUrl: "https://developer.spotify.com/dashboard",
      },
      { key: "clientSecret", label: "Client secret", kind: "clientSecret", secret: true },
    ],
    defaults: { enabled: false, priority: 25 },
    beetsPlugins: ["spotify"],

    async searchArtists(query, ctx) {
      const data = await get("/search", ctx, { type: "artist", limit: "10", q: query });
      return listOf(field(field(data, "artists"), "items")).map((item): ProviderArtist => ({
        name: textOf(field(item, "name")) ?? "",
        mbid: null,
        imageUrl: firstImage(item),
        genres: listOf(field(item, "genres")).flatMap((genre) => textOf(genre) ?? []),
        sources: [ref("artist", field(item, "id"))],
      }));
    },

    async getArtistCatalog(artist, ctx) {
      const source = artist.sources.find((entry) => entry.providerId === SPOTIFY_PROVIDER_ID);
      const id = source?.externalId.replace(/^artist:/, "");
      if (!id) return [];
      const data = await get(`/artists/${encodeURIComponent(id)}/albums`, ctx, {
        include_groups: "album,single",
        limit: "50",
      });
      return listOf(field(data, "items")).map((item) => album(item, artist.name));
    },

    lookupAlbum,

    async lookupTrack(artistName, trackTitle, ctx) {
      const data = await get("/search", ctx, {
        type: "track",
        limit: "10",
        q: `track:"${quote(trackTitle)}" artist:"${quote(artistName)}"`,
      });
      return listOf(field(field(data, "tracks"), "items")).map((item) => track(item, artistName));
    },

    async getArt(target, ctx) {
      const source = target.sources.find(
        (entry) =>
          entry.providerId === SPOTIFY_PROVIDER_ID && entry.externalId.startsWith("album:"),
      );
      const data = source ? await get(`/albums/${source.externalId.slice(6)}`, ctx) : null;
      const url = data
        ? firstImage(data)
        : (await lookupAlbum(target.artistName, target.title, ctx))?.coverUrl;
      return url ? [{ url, kind: "front" as const, sources: source ? [source] : [] }] : [];
    },
  };
}

export const spotifyProvider = createSpotifyProvider();
