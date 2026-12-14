// Hooks the upstream wiring points call (each marked "Fork wiring point" in
// upstream code and listed in docs/FORK.md):
//
//  - libraryFileScanner.ts: forkScanMetadata() keeps the IDs an applied ID
//    correction gave a file, so a rescan of a file whose tags are stale (Beets
//    `write: no`) doesn't undo the correction; forkScanExclusion() leaves out
//    the clean-version quarantine folder and, when the user opts in, Beets
//    managed folders.
//  - libraryFiles/cleanup.ts ("Clean up Library"): forkCleanupSkipsTagFill()
//    leaves tags of Beets-identified files to Beets (isIdentifiedByOutsideIndex);
//    forkCleanupSkipsFile() keeps clean versions held back by clean-version
//    stripping out of renames/duplicate removal.
//  - playlists/flowPlaylistConfig.ts: forkFilterPlaylistTracks() keeps hidden
//    clean versions out of saved playlists and flows.
//
// Every hook is a no-op when fork.db does not exist or nothing applies, and a
// failure inside a hook never breaks the upstream operation (it logs and
// returns the upstream value unchanged).

import path from "node:path";
import type Database from "better-sqlite3";
import { readForkSetting } from "../db/forkSettings.ts";
import { peekForkDb } from "../db/forkDb.ts";
import { isIdentifiedByOutsideIndex, readBeetsSource } from "./store.ts";

type CommonLike = {
  mbRecordingId?: string;
  mbReleaseTrackId?: string;
  mbReleaseId?: string;
  mbReleaseGroupId?: string;
  mbArtistId?: string[];
  mbAlbumArtistId?: string[];
};

type Ids = {
  recordingMbid?: string | null;
  releaseMbid?: string | null;
  releaseGroupMbid?: string | null;
  releaseTrackMbid?: string | null;
  artistMbid?: string | null;
  albumArtistMbid?: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown) => (typeof value === "string" && value ? value : null);

function safely<T>(fallback: T, run: (db: Database.Database) => T, db = peekForkDb()): T {
  if (!db) return fallback;
  try {
    return run(db);
  } catch {
    return fallback;
  }
}

export function identityOverride(db: Database.Database, filePath: string): Ids | null {
  const row = db
    .prepare<[string], { ids_json: string }>(
      "SELECT ids_json FROM fork_identity_overrides WHERE path = ?",
    )
    .get(filePath);
  if (!row) return null;
  const parsed: unknown = JSON.parse(row.ids_json);
  if (!isRecord(parsed)) return null;
  return {
    recordingMbid: str(parsed.recordingMbid),
    releaseMbid: str(parsed.releaseMbid),
    releaseGroupMbid: str(parsed.releaseGroupMbid),
    releaseTrackMbid: str(parsed.releaseTrackMbid),
    artistMbid: str(parsed.artistMbid),
    albumArtistMbid: str(parsed.albumArtistMbid),
  };
}

/** Overlay the IDs an applied ID correction gave this file onto freshly read tags. */
export function applyIdentityOverride<M extends { common?: CommonLike }>(
  metadata: M,
  ids: Ids | null,
): M {
  if (!ids) return metadata;
  const common: CommonLike = { ...metadata.common };
  if (ids.recordingMbid) common.mbRecordingId = ids.recordingMbid;
  if (ids.releaseMbid) common.mbReleaseId = ids.releaseMbid;
  if (ids.releaseGroupMbid) common.mbReleaseGroupId = ids.releaseGroupMbid;
  if (ids.releaseTrackMbid) common.mbReleaseTrackId = ids.releaseTrackMbid;
  if (ids.artistMbid) common.mbArtistId = [ids.artistMbid];
  if (ids.albumArtistMbid) common.mbAlbumArtistId = [ids.albumArtistMbid];
  return Object.assign({}, metadata, { common });
}

/** Scanner hook: tags read from `filePath`, with Beets' corrected IDs when an ID correction applied. */
export function forkScanMetadata<M extends { common?: CommonLike }>(
  metadata: M,
  filePath: string,
  db = peekForkDb(),
): M {
  return safely(
    metadata,
    (forkDb) => applyIdentityOverride(metadata, identityOverride(forkDb, filePath)),
    db,
  );
}

const within = (root: string, filePath: string) => {
  const relative = path.relative(root, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** Folders scans should skip: the clean-version quarantine, plus Beets folders when opted in. */
export function forkExcludedFolders(db: Database.Database) {
  const folders: string[] = [];
  const clean = readForkSetting(db, "cleanVersion");
  if (clean.fileQuarantine.enabled && clean.fileQuarantine.folder)
    folders.push(clean.fileQuarantine.folder);
  const source = readBeetsSource(db);
  // The settings route stores Beets' music directory here when the list was left empty.
  if (source.enabled && source.settings.excludeBeetsFolders)
    folders.push(...source.settings.beetsFolders);
  return folders.map((folder) => path.resolve(folder));
}

/** Scanner hook: wrap upstream's isExcluded with the fork's excluded folders. */
export function forkScanExclusion(
  isExcluded: (filePath: string) => boolean,
  db = peekForkDb(),
): (filePath: string) => boolean {
  const folders = safely<string[]>([], (forkDb) => forkExcludedFolders(forkDb), db);
  if (folders.length === 0) return isExcluded;
  return (filePath) =>
    isExcluded(filePath) || folders.some((folder) => within(folder, path.resolve(filePath)));
}

/** Clean up hook: Beets identified this file, so Aurral leaves its tags to Beets. */
export function forkCleanupSkipsTagFill(filePath: string, db = peekForkDb()) {
  return safely(false, (forkDb) => isIdentifiedByOutsideIndex(forkDb, { path: filePath }), db);
}

export const FORK_CLEANUP_SKIP_REASON = "Identified by Beets; Beets manages this file's tags.";

/** Clean up hook: a clean version held back by clean-version stripping is left alone. */
export function forkCleanupSkipsFile(filePath: string, db = peekForkDb()) {
  return safely(
    false,
    (forkDb) =>
      forkDb
        .prepare<[string], { found: number }>(
          "SELECT 1 AS found FROM fork_clean_quarantine WHERE path = ? AND mode = 'hidden' LIMIT 1",
        )
        .get(filePath) !== undefined,
    db,
  );
}

export function hiddenCleanTrackIds(db: Database.Database) {
  return new Set(
    db
      .prepare<[], { track_id: number }>(
        "SELECT track_id FROM fork_clean_quarantine WHERE mode = 'hidden'",
      )
      .all()
      .map((row) => row.track_id),
  );
}

/**
 * Playlist/flow save hook: drop entries linked to hidden clean versions.
 * `links[i]` belongs to `tracks[i]`; both come back filtered in step.
 */
export function forkFilterPlaylistTracks<T, L extends { libraryTrackId: number | null }>(
  tracks: readonly T[],
  links: readonly (L | undefined)[],
  db = peekForkDb(),
): { tracks: T[]; links: (L | undefined)[] } {
  const hidden = safely(new Set<number>(), hiddenCleanTrackIds, db);
  if (hidden.size === 0) return { tracks: [...tracks], links: [...links] };
  const keep = tracks.map((_, index) => {
    const id = links[index]?.libraryTrackId;
    return id === null || id === undefined || !hidden.has(id);
  });
  return {
    tracks: tracks.filter((_, index) => keep[index]),
    links: links.filter((_, index) => keep[index]),
  };
}
