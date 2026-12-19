// A pasted streaming link becomes a normal in-app destination: the owned
// album when the library has it, otherwise the artist page (where provider
// catalogs are merged), otherwise a search.

import { searchLibrary } from "./api/endpoints/search.ts";

type ResolvedLink = {
  kind: "track" | "album" | "artist" | null;
  artist: { name: string | null; mbid: string | null };
  album: { title: string; mbid: string | null } | null;
  track: { title?: string | null; mbid: string | null } | null;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const searchPath = (...parts: (string | null | undefined)[]) => {
  const query = parts.map(text).filter(Boolean).join(" ");
  return query ? `/search?q=${encodeURIComponent(query)}` : null;
};

const artistPath = (artist: { name: string | null; mbid: string | null }) => {
  if (artist.mbid) return `/artist/${encodeURIComponent(artist.mbid)}`;
  return searchPath(artist.name);
};

const albumPath = (albumId: string | number, trackId?: string | number | null) =>
  `/album/${encodeURIComponent(String(albumId))}${
    trackId == null ? "" : `?track=${encodeURIComponent(String(trackId))}`
  }`;

async function trackPath(link: ResolvedLink) {
  const artist = text(link.artist.name);
  const title = text(link.track?.title);
  if (!title) return searchPath(artist);
  const results = await searchLibrary([artist, title].filter(Boolean).join(" "), { limit: 6 });
  const owned = results.tracks.find((track) => track.inLibrary && track.libraryAlbumId);
  if (owned?.libraryAlbumId) return albumPath(owned.libraryAlbumId, owned.libraryTrackId);
  // Not owned: the artist page is where provider catalogs are merged, which
  // is more useful than an empty search for the exact title.
  return null;
}

const linkDetail = (link: ResolvedLink) => {
  if (link.kind === "track") return text(link.track?.title);
  if (link.kind === "album") return text(link.album?.title);
  return "";
};

export const linkLabel = (link: ResolvedLink) =>
  [text(link.artist.name), linkDetail(link)].filter(Boolean).join(" - ");

/** Where to go for a resolved link, or null when the service didn't recognize it. */
export async function linkTarget(link: ResolvedLink): Promise<string | null> {
  if (link.kind === "artist") return artistPath(link.artist);
  if (link.kind === "album") return searchPath(link.artist.name, link.album?.title);
  if (link.kind === "track") return (await trackPath(link)) ?? artistPath(link.artist);
  return null;
}

export type { ResolvedLink };
