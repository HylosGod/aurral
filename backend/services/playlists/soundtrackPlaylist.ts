// Soundtrack releases assembled from songs already in the library become
// playlists instead of duplicate album downloads.
//
// A soundtrack whose every recording already exists in the library on
// another release (the licensed-songs-assembled-for-a-film case) needs no
// new files: the same recordings are simply gathered into a static
// playlist named after the soundtrack. Soundtracks with their own
// recordings (score cues, soundtrack-only songs) are not covered and
// download as albums as before.

import { db } from "../../config/db-sqlite.ts";
import { logger } from "../logger.ts";
import { fillJobFromLibrary } from "../downloadJobs/fileReuse.ts";
import type { DownloadJob } from "../downloadJobs/downloadTracker.ts";
import type { ReleaseManifest } from "../releaseManifest.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";
import { discardLibraryJobs, linkTracksToLibrary } from "./playlistLibrary.ts";
import { normalizePlaylistTrack } from "./playlistTracks.ts";
import { playlistManager } from "./playlistManager.ts";

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

export function isSoundtrackManifest(manifest: ReleaseManifest | null | undefined): boolean {
  return Boolean(
    manifest?.secondaryTypes?.some((type) => lower(type) === "soundtrack"),
  );
}

type CoveredTrack = { id: number; title: string; artist_name: string | null; mbid: string | null };

const coveredTrackStmt = db.prepare<[string, string], CoveredTrack>(`
  SELECT track.id, track.title, track.artist_name, track.mbid
  FROM library_tracks AS track
  JOIN library_album_tracks AS link ON link.track_id = track.id
  JOIN library_albums AS album ON album.id = link.album_id
  WHERE track.mbid = ?
    AND COALESCE(album.release_group_mbid, album.mbid, '') != ?
    AND (track.monitored = 1 OR EXISTS (
      SELECT 1 FROM library_media_files AS media
      WHERE media.track_id = track.id AND media.available = 1
    ))
  ORDER BY track.id LIMIT 1
`);

/**
 * The library tracks covering every recording on this manifest, or null
 * when any recording is not already in the library on another release.
 */
export function manifestCoveredLibraryTracks(
  manifest: ReleaseManifest,
): CoveredTrack[] | null {
  if (!manifest.tracks.length) return null;
  const groupMbid = lower(manifest.releaseGroupMbid);
  const covered: CoveredTrack[] = [];
  for (const track of manifest.tracks) {
    const recordingIds = [track.recordingMbid, ...(track.recordingMbidAliases ?? [])].filter(
      (id): id is string => Boolean(id),
    );
    let hit: CoveredTrack | undefined;
    for (const recordingId of recordingIds) {
      hit = coveredTrackStmt.get(recordingId, groupMbid);
      if (hit) break;
    }
    if (!hit) return null;
    covered.push(hit);
  }
  return covered;
}

export type SoundtrackPlaylistTrack = {
  libraryTrackId: number;
  trackName: string;
  artistName?: string | null;
  trackMbid?: string | null;
  albumName?: string | null;
};

/**
 * Create the static playlist for a covered soundtrack unless one with the
 * same name already exists. Returns the playlist id (existing or new).
 */
export async function createSoundtrackPlaylistIfAbsent({
  name,
  tracks,
}: {
  name: string;
  tracks: SoundtrackPlaylistTrack[];
}): Promise<string | null> {
  const title = name.trim();
  if (!title || tracks.length === 0) return null;
  const existing = flowPlaylistConfig
    .getStaticPlaylists()
    .find((playlist) => lower(playlist.name) === lower(title));
  if (existing) return existing.id;
  const inputs = tracks.flatMap((track) => normalizePlaylistTrack(track) ?? []);
  if (inputs.length === 0) return null;
  const linked = await linkTracksToLibrary(inputs, { startedByPlaylist: null, download: false });
  let playlist: { id: string };
  try {
    playlist = linked.commit(() =>
      flowPlaylistConfig.createStaticPlaylist({
        name: title,
        tracks: linked.tracks,
        ownerUserId: null,
      }),
    );
  } catch (error) {
    await discardLibraryJobs(linked.createdJobIds).catch(() => {});
    throw error;
  }
  try {
    await playlistManager.ensurePlaylistArtwork(playlist.id);
    playlistManager.requestPlaylistSync([playlist.id]);
    await playlistManager.scheduleScanLibrary(true);
  } catch (error) {
    logger.warn("playlists", "Soundtrack playlist saved but sync setup failed", {
      playlistId: playlist.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return playlist.id;
}

/**
 * Grab-layer conversion: when an automated album grab targets a soundtrack
 * whose recordings are all already in the library, settle the jobs from
 * library copies and gather them into a playlist instead of downloading
 * duplicate files. Returns true when the grab was converted.
 */
export async function trySoundtrackPlaylistConversion({
  job,
  groupJobs,
  manifest,
}: {
  job: DownloadJob;
  groupJobs: readonly DownloadJob[];
  manifest: ReleaseManifest;
}): Promise<boolean> {
  if (!isSoundtrackManifest(manifest)) return false;
  const covered = manifestCoveredLibraryTracks(manifest);
  if (!covered) return false;
  const filled = await fillJobFromLibrary(job).catch(() => false);
  if (!filled) return false;
  for (const groupJob of groupJobs) {
    if (groupJob.id === job.id) continue;
    await fillJobFromLibrary(groupJob).catch(() => false);
  }
  const name = manifest.groupTitle || manifest.title;
  await createSoundtrackPlaylistIfAbsent({
    name,
    tracks: covered.map((track) => ({
      libraryTrackId: track.id,
      trackName: track.title,
      artistName: track.artist_name,
      trackMbid: track.mbid,
      albumName: name,
    })),
  }).catch((error) => {
    logger.warn("playlists", "Could not create soundtrack playlist from library copies", {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  return true;
}
