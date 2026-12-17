import { releaseTypeOf, type LibraryAlbum } from "./libraryPageData.ts";

const SINGLE_LIKE = new Set(["Single", "EP"]);

export const isSingleLike = (album: LibraryAlbum) =>
  SINGLE_LIKE.has(releaseTypeOf(album) ?? "");

/**
 * IDs of Single/EP albums whose every track is already on a non-single album
 * by the same artist. Lists hide these entries (nothing is deleted, files are
 * untouched) so a song that belongs to an album is not shown twice. An album
 * with any track the parent does not have stays visible.
 */
export function containedSingleAlbumIds(
  albums: LibraryAlbum[],
  getAlbumTracks: (album: LibraryAlbum) => { id: string | number }[],
): Set<string> {
  const trackIdsByAlbum = new Map<string, Set<string>>();
  for (const album of albums) {
    trackIdsByAlbum.set(
      String(album.id),
      new Set(getAlbumTracks(album).map((track) => String(track.id))),
    );
  }
  const hidden = new Set<string>();
  for (const album of albums) {
    if (!isSingleLike(album)) continue;
    const own = trackIdsByAlbum.get(String(album.id));
    if (!own || own.size === 0) continue;
    const parent = albums.find((other) => {
      if (String(other.id) === String(album.id) || isSingleLike(other)) return false;
      if (String(other.artistId) !== String(album.artistId)) return false;
      const their = trackIdsByAlbum.get(String(other.id));
      return Boolean(their && their.size >= own.size && [...own].every((id) => their.has(id)));
    });
    if (parent) hidden.add(String(album.id));
  }
  return hidden;
}
