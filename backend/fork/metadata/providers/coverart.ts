// Album art: Cover Art Archive first, fetchart-style fallbacks after.
// Mirrors Beets' `fetchart` + `embedart` plugins. Aurral already serves
// release-group covers (services/releaseGroupCoverService.ts); this provider is
// for provider-only albums and mirrors fetchart's source ORDER.
//
// Sources Aurral itself queries here: coverart (Cover Art Archive by MBID),
// the album's own provider cover, itunes, deezer. The other fetchart sources
// (filesystem, amazon, albumart, wikipedia, fanarttv, lastfm, spotify) run in
// Beets' fetchart during Beets jobs, where the overlay passes the same order.

import { deezerSend } from "../../../services/apiClients/deezer.ts";
import { createPacedClient, field, listOf, looseName, textOf, type FetchFn } from "../http.ts";
import type { MetadataProvider, ProviderAlbum, ProviderArt, ProviderContext } from "../types.ts";

/** Same source names Beets' fetchart uses, so one ordered list drives both. */
export const FETCHART_SOURCES = [
  "filesystem",
  "coverart",
  "itunes",
  "amazon",
  "albumart",
  "wikipedia",
  "fanarttv",
  "lastfm",
  "spotify",
  "deezer",
] as const;

export type CoverArtOptions = {
  sources: (typeof FETCHART_SOURCES)[number][];
  minWidth: number;
  embed: boolean;
};

const AURRAL_SOURCES = new Set(["coverart", "itunes", "deezer"]);

type DeezerSend = (
  path: string,
  config: { query?: Record<string, string | number>; timeoutMs: number; signal?: AbortSignal },
) => Promise<unknown>;

export function createCoverartProvider({
  fetchFn,
  deezer = deezerSend,
}: { fetchFn?: FetchFn; deezer?: DeezerSend } = {}): MetadataProvider {
  const caa = createPacedClient({ name: "Cover Art Archive", minIntervalMs: 200, fetchFn });
  const itunes = createPacedClient({ name: "iTunes", minIntervalMs: 3000, fetchFn });

  async function fromCoverArtArchive(
    album: ProviderAlbum,
    ctx: ProviderContext,
  ): Promise<ProviderArt[]> {
    if (!album.mbid) return [];
    for (const kind of ["release-group", "release"]) {
      const data = await caa.json(`https://coverartarchive.org/${kind}/${album.mbid}`, {
        signal: ctx.signal,
        emptyOn: [404, 400],
      });
      const images = listOf(field(data, "images"));
      if (images.length) {
        return images.flatMap((image): ProviderArt[] => {
          const url = textOf(field(image, "image"));
          const front = field(image, "front") === true;
          return url
            ? [
                {
                  url,
                  kind: front ? "front" : "other",
                  sources: [{ providerId: "coverart", externalId: `${kind}:${album.mbid}` }],
                },
              ]
            : [];
        });
      }
    }
    return [];
  }

  async function fromItunes(album: ProviderAlbum, ctx: ProviderContext): Promise<ProviderArt[]> {
    const term = `${album.artistName} ${album.title}`;
    const data = await itunes.json(
      `https://itunes.apple.com/search?${new URLSearchParams({ term, entity: "album", limit: "5" })}`,
      { signal: ctx.signal },
    );
    const wanted = looseName(album.title);
    const match = listOf(field(data, "results")).find((result) =>
      looseName(textOf(field(result, "collectionName")) ?? "").startsWith(wanted),
    );
    const url = textOf(field(match, "artworkUrl100"));
    return url
      ? [
          {
            url: url.replace(/100x100bb/, "1200x1200bb"),
            kind: "front",
            sources: [
              {
                providerId: "coverart",
                externalId: `itunes:${String(field(match, "collectionId"))}`,
              },
            ],
          },
        ]
      : [];
  }

  async function fromDeezer(album: ProviderAlbum, ctx: ProviderContext): Promise<ProviderArt[]> {
    const ref = album.sources.find((source) => source.providerId === "deezer");
    const data = ref
      ? await deezer(`/album/${ref.externalId}`, { timeoutMs: 5000, signal: ctx.signal })
      : listOf(
          field(
            await deezer("/search/album", {
              query: { q: `artist:"${album.artistName}" album:"${album.title}"`, limit: 3 },
              timeoutMs: 5000,
              signal: ctx.signal,
            }),
            "data",
          ),
        )[0];
    const url = textOf(field(data, "cover_xl")) ?? textOf(field(data, "cover_big"));
    return url
      ? [
          {
            url,
            kind: "front",
            sources: [{ providerId: "deezer", externalId: String(field(data, "id")) }],
          },
        ]
      : [];
  }

  const SOURCES: Record<
    string,
    (album: ProviderAlbum, ctx: ProviderContext) => Promise<ProviderArt[]>
  > = {
    coverart: fromCoverArtArchive,
    itunes: fromItunes,
    deezer: fromDeezer,
  };

  return {
    id: "coverart",
    displayName: "Album art (Cover Art Archive + fetchart sources)",
    description:
      "Finds album art in fetchart's source order (Cover Art Archive, iTunes, Deezer here; all fetchart sources in Beets runs).",
    capabilities: ["art"],
    requiredCredentials: [],
    defaults: { enabled: true, priority: 40 },
    beetsPlugins: ["fetchart", "embedart"],

    async getArt(album, ctx) {
      const configured = listOf(ctx.settings.options.sources).flatMap(
        (source) => textOf(source) ?? [],
      );
      const order = (configured.length ? configured : ["coverart", "itunes", "deezer"]).filter(
        (source) => AURRAL_SOURCES.has(source),
      );
      if (album.coverUrl && !album.mbid)
        return [{ url: album.coverUrl, kind: "front", sources: album.sources.slice(0, 1) }];
      for (const source of order) {
        const art = await (SOURCES[source]?.(album, ctx) ?? Promise.resolve([])).catch(() => []);
        if (art.length) return art;
      }
      return album.coverUrl
        ? [{ url: album.coverUrl, kind: "front", sources: album.sources.slice(0, 1) }]
        : [];
    },
  };
}

export const coverartProvider = createCoverartProvider();
