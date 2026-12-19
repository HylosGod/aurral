// YouTube Music metadata via the server's existing youtubei.js session.
// Unofficial and keyless: the same Innertube surface already used for
// playlist imports and artist videos. Disabled by default.

import {
  youtubeArtistSearch,
  youtubeSongSearch,
  type YoutubeArtistResult,
  type YoutubeSongResult,
} from "../../../services/apiClients/youtube.ts";
import type {
  MetadataProvider,
  ProviderArtist,
  ProviderContext,
  ProviderTrack,
} from "../types.ts";

type SongSearch = { search(query: string): Promise<YoutubeSongResult[]> };
type ArtistSearch = { search(query: string): Promise<YoutubeArtistResult[]> };

const songProviderTrack = (song: YoutubeSongResult, fallbackArtist: string): ProviderTrack => ({
  title: song.title,
  artistName: song.artists.filter(Boolean).join(", ") || fallbackArtist,
  albumTitle: song.album,
  durationMs: song.durationSec ? song.durationSec * 1000 : null,
  mbid: null,
  sources: [
    {
      providerId: "youtubeMusic",
      externalId: song.id,
      url: `https://music.youtube.com/watch?v=${encodeURIComponent(song.id)}`,
    },
  ],
});

export function createYoutubeMusicProvider({
  songSearch = youtubeSongSearch,
  artistSearch = youtubeArtistSearch,
}: {
  songSearch?: SongSearch;
  artistSearch?: ArtistSearch;
} = {}): MetadataProvider {
  return {
    id: "youtubeMusic",
    displayName: "YouTube Music",
    description:
      "Artist and song search through YouTube Music. Useful when MusicBrainz or Discogs have a gap; it is an unofficial API.",
    capabilities: ["artistSearch", "trackLookup"],
    requiredCredentials: [],
    defaults: { enabled: false, priority: 40 },
    beetsPlugins: [],

    async searchArtists(query: string, _ctx: ProviderContext): Promise<ProviderArtist[]> {
      const artists = await artistSearch.search(query);
      return artists.map((artist) => ({
        name: artist.name,
        imageUrl: artist.image,
        mbid: null,
        sources: [
          {
            providerId: "youtubeMusic",
            externalId: artist.id,
            url: `https://music.youtube.com/channel/${encodeURIComponent(artist.id)}`,
          },
        ],
      }));
    },

    async lookupTrack(
      artistName: string,
      trackTitle: string,
      _ctx: ProviderContext,
    ): Promise<ProviderTrack[]> {
      const query = [artistName, trackTitle].filter(Boolean).join(" ").trim();
      if (!query) return [];
      const songs = await songSearch.search(query);
      return songs.slice(0, 5).map((song) => songProviderTrack(song, artistName));
    },
  };
}

export const youtubeMusicProvider = createYoutubeMusicProvider();
