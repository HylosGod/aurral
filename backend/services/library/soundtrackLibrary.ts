// Soundtrack releases assembled from songs already in the library settle from
// those copies instead of downloading duplicate files.
//
// A soundtrack whose every recording already exists in the library on another
// release (the licensed-songs-assembled-for-a-film case) needs no new files:
// the grab is settled from the library copies. Soundtracks with their own
// recordings (score cues, soundtrack-only songs) are not covered and download
// as albums as before. Nothing here creates or touches the user's playlists:
// the album itself is the presentation.

import { db } from "../../config/db-sqlite.ts";
import { fillJobFromLibrary } from "../downloadJobs/fileReuse.ts";
import type { DownloadJob } from "../downloadJobs/downloadTracker.ts";
import type { ReleaseManifest } from "../releaseManifest.ts";

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

export function isSoundtrackManifest(manifest: ReleaseManifest | null | undefined): boolean {
  return Boolean(manifest?.secondaryTypes?.some((type) => lower(type) === "soundtrack"));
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
export function manifestCoveredLibraryTracks(manifest: ReleaseManifest): CoveredTrack[] | null {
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

/**
 * Grab-layer conversion: when an automated album grab targets a soundtrack
 * whose recordings are all already in the library, settle the jobs from
 * library copies instead of downloading duplicate files. Returns true when
 * the grab was converted.
 */
export async function trySoundtrackLibraryConversion({
  job,
  groupJobs,
  manifest,
}: {
  job: DownloadJob;
  groupJobs: readonly DownloadJob[];
  manifest: ReleaseManifest;
}): Promise<boolean> {
  if (!isSoundtrackManifest(manifest)) return false;
  if (!manifestCoveredLibraryTracks(manifest)) return false;
  const filled = await fillJobFromLibrary(job).catch(() => false);
  if (!filled) return false;
  for (const groupJob of groupJobs) {
    if (groupJob.id === job.id) continue;
    await fillJobFromLibrary(groupJob).catch(() => false);
  }
  return true;
}
