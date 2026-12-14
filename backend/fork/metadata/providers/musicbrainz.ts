// MusicBrainz provider: wraps Aurral's existing metadata service. All traffic
// goes through backend/services/providers/metadataProvider.ts, which caches,
// shares in-flight requests, paces, and backs off (AGENTS.md rule 5). Never call
// MusicBrainz or AurralBrainz another way from the fork.

import {
  getAlbumByMbid,
  listArtistAlbums,
  resolveAlbumByArtistAndTitle,
  searchArtists,
  searchTracks,
} from "../../../services/providers/metadataProvider.ts";
import type { MetadataProvider, ProviderAlbum, ProviderArtist, ProviderTrack } from "../types.ts";

export const MUSICBRAINZ_PROVIDER_ID = "musicbrainz";

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const musicbrainzProvider: MetadataProvider = {
  id: MUSICBRAINZ_PROVIDER_ID,
  displayName: "MusicBrainz",
  description:
    "Aurral's built-in catalogue (MusicBrainz via AurralBrainz). Default source of truth.",
  capabilities: ["artistSearch", "artistCatalog", "albumLookup", "trackLookup", "genres"],
  requiredCredentials: [],
  defaults: { enabled: true, priority: 0 },
  beetsPlugins: ["musicbrainz", "mbsync"],

  async searchArtists(query, { signal }) {
    const { items: artists } = await searchArtists(query, { signal, limit: 10 });
    return artists.map((artist): ProviderArtist => ({
      name: artist.name,
      sortName: artist.sortName,
      disambiguation: artist.disambiguation || null,
      mbid: artist.id,
      imageUrl: artist.images[0]?.url ?? null,
      genres: artist.genres,
      sources: [
        {
          providerId: MUSICBRAINZ_PROVIDER_ID,
          externalId: artist.id,
          url: `https://musicbrainz.org/artist/${artist.id}`,
        },
      ],
    }));
  },

  async getArtistCatalog(artist, { signal }) {
    if (!artist.mbid) return [];
    const albums = await listArtistAlbums(artist.mbid, { signal });
    return albums.map((album): ProviderAlbum => ({
      title: album.title,
      artistName: album.artistName,
      primaryType: album.type,
      releaseDate: album.firstReleaseDate,
      coverUrl: album.cover,
      mbid: album.id,
      trackCount: album.trackCount,
      sources: [
        {
          providerId: MUSICBRAINZ_PROVIDER_ID,
          externalId: album.id,
          url: `https://musicbrainz.org/release-group/${album.id}`,
        },
      ],
    }));
  },

  async lookupAlbum(artistName, albumTitle, { signal }) {
    const id = await resolveAlbumByArtistAndTitle({ artistName, albumTitle });
    if (!id) return null;
    const album = await getAlbumByMbid(id, { signal });
    return {
      title: album.title,
      artistName: album.artists[0]?.name ?? artistName,
      primaryType: album.type,
      releaseDate: album.releaseDate,
      coverUrl: album.cover,
      mbid: album.id,
      sources: [
        {
          providerId: MUSICBRAINZ_PROVIDER_ID,
          externalId: album.id,
          url: `https://musicbrainz.org/release-group/${album.id}`,
        },
      ],
    };
  },

  async lookupTrack(artistName, trackTitle, { signal }) {
    const tracks = await searchTracks(trackTitle, { artistName, signal });
    return tracks
      .filter((track) => sameName(track.artistName, artistName))
      .map((track): ProviderTrack => ({
        title: track.title,
        artistName: track.artistName,
        albumTitle: track.albumTitle,
        durationMs: track.durationMs,
        mbid: track.recordingId || null,
        sources: [
          {
            providerId: MUSICBRAINZ_PROVIDER_ID,
            externalId: track.recordingId,
            url: `https://musicbrainz.org/recording/${track.recordingId}`,
          },
        ],
      }));
  },

  async getGenres(artistName, albumTitle, { signal }) {
    if (albumTitle) {
      const id = await resolveAlbumByArtistAndTitle({ artistName, albumTitle });
      const album = id ? await getAlbumByMbid(id, { signal }) : null;
      if (album?.genres.length) return album.genres;
    }
    const { items } = await searchArtists(artistName, { signal, limit: 5 });
    return items.find((artist) => sameName(artist.name, artistName))?.genres ?? [];
  },
};
