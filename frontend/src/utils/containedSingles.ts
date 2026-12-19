import { releaseTypeOf, type LibraryAlbum } from "./libraryPageData.ts";

// How "big" a release is. A Single may live inside an EP or an album, an EP
// inside an album; equal ranks never contain each other.
const RELEASE_RANK: Record<string, number> = { Single: 1, EP: 2 };

const rankOf = (album: LibraryAlbum) => RELEASE_RANK[releaseTypeOf(album) ?? ""] ?? 3;

export const isSingleLike = (album: LibraryAlbum) => rankOf(album) < 3;

const rawTypeOf = (album: LibraryAlbum) => {
  const metadata = (album.metadata ?? {}) as {
    albumType?: string | null;
    releaseType?: string | null;
    tags?: Record<string, unknown>;
  };
  const tags = metadata.tags ?? {};
  const tagType = tags.releaseType ?? tags.releasetype;
  const first = Array.isArray(tagType) ? tagType[0] : tagType;
  return String(metadata.albumType || metadata.releaseType || first || "").toLowerCase();
};

// A greatest-hits or compilation does not absorb the single it reprints.
const isCompilation = (album: LibraryAlbum) =>
  /compilation|greatest hits|best of|anthology/.test(
    `${rawTypeOf(album)} ${album.title.toLowerCase()}`,
  );

type AlbumTrackLike = { id: string | number; title?: string | null };

const titleKey = (value: unknown) =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * IDs of Single/EP albums whose every track is already on a bigger release
 * (EP or album) by the same artist. Lists hide these entries - nothing is
 * deleted and files are untouched - so a song that belongs to an album is not
 * shown twice. A release with any track the parent lacks stays visible.
 */
export function containedSingleAlbumIds(
  albums: LibraryAlbum[],
  getAlbumTracks: (album: LibraryAlbum) => AlbumTrackLike[],
): Set<string> {
  type TrackRef = { id: string; title: string };
  const tracksByAlbum = new Map<string, TrackRef[]>();
  for (const album of albums) {
    tracksByAlbum.set(
      String(album.id),
      getAlbumTracks(album).map((track) => ({
        id: String(track.id),
        title: titleKey(track.title),
      })),
    );
  }
  // Same song can be separate rows per release: match by ID or by title.
  const contains = (their: TrackRef[], track: TrackRef) =>
    their.some(
      (entry) => entry.id === track.id || Boolean(track.title && entry.title === track.title),
    );
  const hidden = new Set<string>();
  for (const album of albums) {
    const ownRank = rankOf(album);
    if (ownRank >= 3) continue;
    const own = tracksByAlbum.get(String(album.id));
    if (!own || own.length === 0) continue;
    const parent = albums.find((other) => {
      if (String(other.id) === String(album.id)) return false;
      if (String(other.artistId) !== String(album.artistId)) return false;
      if (rankOf(other) <= ownRank || isCompilation(other)) return false;
      const their = tracksByAlbum.get(String(other.id));
      return Boolean(their && own.every((track) => contains(their, track)));
    });
    if (parent) hidden.add(String(album.id));
  }
  return hidden;
}
