// Deezer provider: public API, no key. Goes through Aurral's own Deezer client
// (services/apiClients/deezer.ts deezerSend), which rate-limits and pauses on
// outages. Explicit flags come from explicit_lyrics / explicit_content_lyrics
// (used by clean-version stripping and the version-type setting).
// Test case: "Crime Affiliates" is on Deezer (1 album) but missing from MusicBrainz.

import { deezerSend } from "../../../services/apiClients/deezer.ts";
import { field, listOf, numberOf, textOf } from "../http.ts";
import type {
  MetadataProvider,
  ProviderAlbum,
  ProviderArtist,
  ProviderContext,
  ProviderTrack,
} from "../types.ts";

export const DEEZER_PROVIDER_ID = "deezer";

export type DeezerSend = (
  path: string,
  config: { query?: Record<string, string | number>; timeoutMs: number; signal?: AbortSignal },
) => Promise<unknown>;

const ref = (kind: string, id: unknown) => ({
  providerId: DEEZER_PROVIDER_ID,
  externalId: String(id),
  url: `https://www.deezer.com/${kind}/${String(id)}`,
});

/** explicit_lyrics (bool) or explicit_content_lyrics (0 no, 1 yes, 3 edited, 4 partial). */
export function deezerExplicit(item: unknown): boolean | null {
  const content = numberOf(field(item, "explicit_content_lyrics"));
  if (content === 1 || content === 4) return true;
  if (content === 0 || content === 3) return false;
  const flag = field(item, "explicit_lyrics");
  return typeof flag === "boolean" ? flag : null;
}

/** 1 explicit, 2 edited/clean, 0 not explicit, null unknown (fork_tracks.explicit). */
export function deezerExplicitCode(item: unknown): number | null {
  const content = numberOf(field(item, "explicit_content_lyrics"));
  if (content === 3) return 2;
  const explicit = deezerExplicit(item);
  if (explicit === null) return null;
  return explicit ? 1 : 0;
}

const quote = (value: string) => value.replace(/"/g, "");

export function createDeezerProvider({
  send = deezerSend,
}: { send?: DeezerSend } = {}): MetadataProvider {
  const list = async (
    path: string,
    ctx: ProviderContext,
    query: Record<string, string | number> = {},
  ) => listOf(field(await send(path, { query, timeoutMs: 8000, signal: ctx.signal }), "data"));

  const album = (item: unknown, artistName: string): ProviderAlbum => ({
    title: textOf(field(item, "title")) ?? "",
    artistName: textOf(field(field(item, "artist"), "name")) ?? artistName,
    primaryType: textOf(field(item, "record_type")),
    releaseDate: textOf(field(item, "release_date")),
    coverUrl: textOf(field(item, "cover_xl")) ?? textOf(field(item, "cover_big")),
    mbid: null,
    explicit: deezerExplicit(item),
    trackCount: numberOf(field(item, "nb_tracks")),
    sources: [ref("album", field(item, "id"))],
  });

  const track = (item: unknown, artistName: string, index?: number): ProviderTrack => ({
    title: textOf(field(item, "title")) ?? "",
    artistName: textOf(field(field(item, "artist"), "name")) ?? artistName,
    albumTitle: textOf(field(field(item, "album"), "title")),
    durationMs: (numberOf(field(item, "duration")) ?? 0) * 1000 || null,
    // Album track lists often omit track_position; the response is in album order.
    trackNumber: numberOf(field(item, "track_position")) ?? (index == null ? null : index + 1),
    discNumber: numberOf(field(item, "disk_number")),
    isrc: textOf(field(item, "isrc")),
    mbid: null,
    explicit: deezerExplicit(item),
    previewUrl: textOf(field(item, "preview")),
    sources: [ref("track", field(item, "id"))],
  });

  return {
    id: DEEZER_PROVIDER_ID,
    displayName: "Deezer",
    description: "Public Deezer catalogue. Good coverage for independent and regional rap.",
    capabilities: ["artistSearch", "artistCatalog", "albumLookup", "trackLookup", "art"],
    requiredCredentials: [],
    defaults: { enabled: true, priority: 20 },
    beetsPlugins: ["deezer"],

    async searchArtists(query, ctx) {
      return (await list("/search/artist", ctx, { q: query, limit: 10 })).map(
        (item): ProviderArtist => ({
          name: textOf(field(item, "name")) ?? "",
          mbid: null,
          imageUrl: textOf(field(item, "picture_xl")) ?? textOf(field(item, "picture_big")),
          sources: [ref("artist", field(item, "id"))],
        }),
      );
    },

    async getArtistCatalog(artist, ctx) {
      const source = artist.sources.find((entry) => entry.providerId === DEEZER_PROVIDER_ID);
      const id =
        source?.externalId ??
        textOf(field((await list("/search/artist", ctx, { q: artist.name, limit: 1 }))[0], "id"));
      if (!id) return [];
      const albums = await list(`/artist/${id}/albums`, ctx, { limit: 500 });
      return albums
        .filter((item) =>
          ["album", "ep", "single"].includes(
            (textOf(field(item, "record_type")) ?? "album").toLowerCase(),
          ),
        )
        .map((item) => album(item, artist.name));
    },

    async lookupAlbum(artistName, albumTitle, ctx, hints) {
      // A cached source ref is exact; searching is only the fallback.
      const known = hints?.sources?.find(
        (source) => source.providerId === DEEZER_PROVIDER_ID && /^\d+$/.test(source.externalId),
      );
      let candidates: unknown[] = [];
      if (!known) {
        candidates = await list("/search/album", ctx, {
          q: `artist:"${quote(artistName)}" album:"${quote(albumTitle)}"`,
          limit: 8,
        });
        if (!candidates.length) {
          // Deezer's field search is strict about punctuation; plain words are not.
          candidates = await list("/search/album", ctx, {
            q: `${artistName} ${albumTitle}`.trim(),
            limit: 8,
          });
        }
        const wantedArtist = artistName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        const wantedTitle = albumTitle.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        const score = (item: unknown) => {
          const title = String(field(item, "title") ?? "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim();
          const artist = String(field(field(item, "artist"), "name") ?? "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim();
          return (
            (title === wantedTitle ? 2 : title.includes(wantedTitle) || wantedTitle.includes(title) ? 1 : 0) +
            (artist === wantedArtist ? 2 : artist.includes(wantedArtist) || wantedArtist.includes(artist) ? 1 : 0)
          );
        };
        candidates = candidates
          .map((item) => ({ item, score: score(item) }))
          .filter((entry) => entry.score >= 3)
          .sort((left, right) => right.score - left.score)
          .map((entry) => entry.item);
      }
      const albumId = known?.externalId ?? String(field(candidates[0], "id") ?? "");
      if (!albumId) return null;
      const detail = await send(`/album/${albumId}`, {
        timeoutMs: 8000,
        signal: ctx.signal,
      }).catch(() => candidates[0] ?? null);
      if (!detail) return null;
      const items = listOf(field(field(detail, "tracks"), "data"));
      const editions = [detail, ...candidates].map((item, index) => {
        const source = ref("album", field(item, "id"));
        return {
          id: source.externalId,
          name: textOf(field(item, "title")) ?? albumTitle,
          date: textOf(field(item, "release_date")),
          trackCount: numberOf(field(item, "nb_tracks")),
          primary: index === 0,
          sources: [source],
        };
      });
      return {
        ...album(detail, artistName),
        tracks: items.map((item, index) => track(item, artistName, index)),
        editions,
      };
    },

    async lookupTrack(artistName, trackTitle, ctx) {
      return (
        await list("/search/track", ctx, {
          q: `artist:"${quote(artistName)}" track:"${quote(trackTitle)}"`,
          limit: 10,
        })
      ).map((item) => track(item, artistName));
    },

    async getArt(target, ctx) {
      const source = target.sources.find((entry) => entry.providerId === DEEZER_PROVIDER_ID);
      const data = source
        ? await send(`/album/${source.externalId}`, { timeoutMs: 8000, signal: ctx.signal })
        : null;
      const url = textOf(field(data, "cover_xl")) ?? target.coverUrl ?? null;
      return url ? [{ url, kind: "front" as const, sources: source ? [source] : [] }] : [];
    },
  };
}

export const deezerProvider = createDeezerProvider();
