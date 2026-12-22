// YouTube Music metadata via the server's existing youtubei.js session.
// Unofficial and keyless: the same Innertube surface already used for
// playlist imports and artist videos. Disabled by default.

import {
  youtubeAlbumDetails,
  youtubeAlbumSearch,
  youtubeArtistCatalog,
  youtubeArtistSearch,
  youtubeSongSearch,
  type YoutubeAlbumDetails,
  type YoutubeAlbumResult,
  type YoutubeArtistResult,
  type YoutubeSongResult,
} from "../../../services/apiClients/youtube.ts";
import { getNormalizedText } from "../../../services/providers/metadataRanking.ts";
import type {
  MetadataProvider,
  ProviderAlbum,
  ProviderArtist,
  ProviderArt,
  ProviderContext,
  ProviderTrack,
} from "../types.ts";

type SongSearch = { search(query: string): Promise<YoutubeSongResult[]> };
type ArtistSearch = { search(query: string): Promise<YoutubeArtistResult[]> };
type AlbumSearch = { search(query: string): Promise<YoutubeAlbumResult[]> };
type AlbumDetails = { fetch(albumId: string): Promise<YoutubeAlbumDetails | null> };
type ArtistCatalog = { fetch(browseId: string): Promise<YoutubeAlbumResult[]> };

const watchSource = (id: string) => ({
  providerId: "youtubeMusic",
  externalId: id,
  url: `https://music.youtube.com/watch?v=${encodeURIComponent(id)}`,
});

const channelSource = (id: string) => ({
  providerId: "youtubeMusic",
  externalId: id,
  url: `https://music.youtube.com/channel/${encodeURIComponent(id)}`,
});

const albumSource = (id: string) => ({
  providerId: "youtubeMusic",
  externalId: id,
  url: `https://music.youtube.com/browse/${encodeURIComponent(id)}`,
});

const songProviderTrack = (song: YoutubeSongResult, fallbackArtist: string): ProviderTrack => ({
  title: song.title,
  artistName: song.artists.filter(Boolean).join(", ") || fallbackArtist,
  albumTitle: song.album,
  durationMs: song.durationSec ? song.durationSec * 1000 : null,
  mbid: null,
  sources: [watchSource(song.id)],
});

const albumProvider = (
  album: YoutubeAlbumResult | YoutubeAlbumDetails,
  fallbackArtist: string,
): ProviderAlbum => ({
  title: album.title,
  artistName: album.artists[0] || fallbackArtist,
  primaryType: album.primaryType,
  releaseDate: album.year,
  coverUrl: album.cover,
  sources: [albumSource(album.id)],
});

const albumTracks = (details: YoutubeAlbumDetails): ProviderTrack[] =>
  details.tracks.map((track) => ({
    title: track.title,
    artistName: track.artists.filter(Boolean).join(", ") || details.artists[0] || "",
    albumTitle: details.title,
    durationMs: track.durationSec ? track.durationSec * 1000 : null,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    mbid: null,
    sources: [albumSource(details.id)],
  }));

export function createYoutubeMusicProvider({
  songSearch = youtubeSongSearch,
  artistSearch = youtubeArtistSearch,
  albumSearch = youtubeAlbumSearch,
  albumDetails = youtubeAlbumDetails,
  artistCatalog = youtubeArtistCatalog,
}: {
  songSearch?: SongSearch;
  artistSearch?: ArtistSearch;
  albumSearch?: AlbumSearch;
  albumDetails?: AlbumDetails;
  artistCatalog?: ArtistCatalog;
} = {}): MetadataProvider {
  return {
    id: "youtubeMusic",
    displayName: "YouTube Music",
    description:
      "Artist, album and song metadata through YouTube Music. Useful when MusicBrainz or Discogs have a gap; it is an unofficial API.",
    capabilities: ["artistSearch", "artistCatalog", "albumLookup", "trackLookup", "art"],
    requiredCredentials: [],
    defaults: { enabled: false, priority: 40 },
    beetsPlugins: [],

    async searchArtists(query: string, _ctx: ProviderContext): Promise<ProviderArtist[]> {
      const artists = await artistSearch.search(query);
      return artists.map((artist) => ({
        name: artist.name,
        imageUrl: artist.image,
        mbid: null,
        sources: [channelSource(artist.id)],
      }));
    },

    async getArtistCatalog(artist, _ctx) {
      const browseId = artist.sources.find((source) => source.providerId === "youtubeMusic")
        ?.externalId;
      if (!browseId) return [];
      return (await artistCatalog.fetch(browseId)).map((album) =>
        albumProvider(album, artist.name),
      );
    },

    async lookupAlbum(artistName: string, albumTitle: string, _ctx) {
      const query = [artistName, albumTitle].filter(Boolean).join(" ").trim();
      if (!query) return null;
      const wantedTitle = getNormalizedText(albumTitle);
      const wantedArtist = getNormalizedText(artistName);
      const [best] = (await albumSearch.search(query))
        .map((album) => {
          const title = getNormalizedText(album.title);
          const artist = getNormalizedText(album.artists.join(" "));
          let score = 0;
          if (title === wantedTitle) score += 2;
          else if (title.includes(wantedTitle) || wantedTitle.includes(title)) score += 1;
          if (wantedArtist && (artist.includes(wantedArtist) || wantedArtist.includes(artist))) {
            score += 1;
          }
          return { album, score };
        })
        .sort((left, right) => right.score - left.score);
      if (!best) return null;
      const details = await albumDetails.fetch(best.album.id);
      if (!details) return albumProvider(best.album, artistName);
      return { ...albumProvider(details, artistName), tracks: albumTracks(details) };
    },

    async lookupTrack(artistName: string, trackTitle: string, _ctx): Promise<ProviderTrack[]> {
      const query = [artistName, trackTitle].filter(Boolean).join(" ").trim();
      if (!query) return [];
      const songs = await songSearch.search(query);
      return songs.slice(0, 5).map((song) => songProviderTrack(song, artistName));
    },

    async getArt(album, _ctx): Promise<ProviderArt[]> {
      if (!album.coverUrl) return [];
      return [{ url: album.coverUrl, kind: "front", sources: album.sources }];
    },
  };
}

export const youtubeMusicProvider = createYoutubeMusicProvider();
