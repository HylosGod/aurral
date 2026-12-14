// ID correction, the old-path fix, and the scan/cleanup/playlist hooks, on
// fixture databases only.
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { ChangeRunError } from "../../backend/fork/changes/runStore.ts";
import {
  applyPathFix,
  parsePathFixOptions,
  previewPathFix,
  revertPathFix,
} from "../../backend/fork/changes/pathFix.ts";
import { writeForkSetting } from "../../backend/fork/db/forkSettings.ts";
import {
  applyIdCorrection,
  previewIdCorrection,
  revertIdCorrection,
} from "../../backend/fork/outsideIndex/idCorrection.ts";
import {
  forkCleanupSkipsFile,
  forkCleanupSkipsTagFill,
  forkFilterPlaylistTracks,
  forkScanExclusion,
  forkScanMetadata,
} from "../../backend/fork/outsideIndex/scanHooks.ts";
import {
  updateBeetsSource,
  DEFAULT_BEETS_SOURCE_SETTINGS,
} from "../../backend/fork/outsideIndex/store.ts";
import { addBeetsEntry, addTrack, fixtureAurralDb, fixtureForkDb, mbid } from "./libraryFixture.ts";

const OPTIONS = { overwrite: false, albums: true, artists: true };

function trackRow(db: ReturnType<typeof fixtureAurralDb>, id: number) {
  return db
    .prepare<[number], { mbid: string | null; identity_key: string; artist_mbid: string | null }>(
      "SELECT mbid, identity_key, artist_mbid FROM library_tracks WHERE id = ?",
    )
    .get(id);
}

test("ID correction: preview, apply exactly that preview, scans keep the IDs, revert restores", () => {
  const aurral = fixtureAurralDb();
  const fork = fixtureForkDb();
  const a = addTrack(aurral, { title: "One", artist: "Artist", album: "LP", path: "/m/a.flac" });
  const b = addTrack(aurral, { title: "Two", artist: "Artist", album: "LP", path: "/m/b.flac" });
  addBeetsEntry(fork, {
    path: "/m/a.flac",
    recordingMbid: mbid(1),
    releaseMbid: mbid(10),
    releaseGroupMbid: mbid(20),
    artistMbid: mbid(30),
    albumArtistMbid: mbid(30),
  });
  addBeetsEntry(fork, {
    path: "/m/b.flac",
    recordingMbid: mbid(2),
    releaseMbid: mbid(10),
    releaseGroupMbid: mbid(20),
    artistMbid: mbid(30),
    albumArtistMbid: mbid(30),
  });
  addBeetsEntry(fork, { path: "/m/not-in-aurral.flac", recordingMbid: mbid(3) });
  addBeetsEntry(fork, { path: "/m/unidentified.flac", recordingMbid: mbid(4), identified: false });

  const preview = previewIdCorrection(fork, aurral, OPTIONS);
  assert.equal(preview.summary.tracks, 2);
  assert.equal(preview.summary.albums, 1);
  assert.equal(preview.summary.artists, 1);
  assert.equal(preview.summary.unmatchedEntries, 1);
  assert.equal(trackRow(aurral, a.trackId)?.mbid, null, "preview writes nothing");

  assert.throws(
    () => applyIdCorrection(fork, aurral, { runId: preview.runId, hash: "0".repeat(64) }),
    ChangeRunError,
  );
  const touched: number[][] = [];
  const applied = applyIdCorrection(
    fork,
    aurral,
    { runId: preview.runId, hash: preview.hash },
    (ids) => touched.push(ids.tracks),
  );
  assert.equal(applied.status, "applied");
  assert.deepEqual(trackRow(aurral, a.trackId), {
    mbid: mbid(1),
    identity_key: `recording:${mbid(1)}`,
    artist_mbid: mbid(30),
  });
  assert.deepEqual(touched[0]?.sort(), [a.trackId, b.trackId].sort());
  const album = aurral
    .prepare<[], { mbid: string; release_group_mbid: string; identity_key: string }>(
      "SELECT mbid, release_group_mbid, identity_key FROM library_albums",
    )
    .get();
  assert.deepEqual(album, {
    mbid: mbid(10),
    release_group_mbid: mbid(20),
    identity_key: `release-group:${mbid(20)}`,
  });
  assert.throws(
    () => applyIdCorrection(fork, aurral, { runId: preview.runId, hash: preview.hash }),
    /already applied/,
  );

  // A rescan reads stale file tags; the override keeps Beets' IDs.
  type ScanCommon = { mbRecordingId?: string; mbAlbumArtistId?: string[] };
  const tags = (common: ScanCommon) => ({ common });
  const scanned = forkScanMetadata(tags({ mbRecordingId: "stale" }), "/m/a.flac", fork);
  assert.equal(scanned.common.mbRecordingId, mbid(1));
  assert.deepEqual(scanned.common.mbAlbumArtistId, [mbid(30)]);
  assert.equal(forkScanMetadata(tags({}), "/m/other.flac", fork).common.mbRecordingId, undefined);

  const reverted = revertIdCorrection(fork, aurral, applied.runId);
  assert.equal(reverted.status, "reverted");
  assert.deepEqual(trackRow(aurral, a.trackId), {
    mbid: null,
    identity_key: "path:/m/a.flac",
    artist_mbid: null,
  });
  assert.equal(
    forkScanMetadata({ common: { mbRecordingId: "stale" } }, "/m/a.flac", fork).common
      .mbRecordingId,
    "stale",
  );
});

test("ID correction: conflicts are skipped, never merged; a changed row makes the run stale", () => {
  const aurral = fixtureAurralDb();
  const fork = fixtureForkDb();
  const holder = addTrack(aurral, { title: "Holder", artist: "X", path: "/m/holder.flac" });
  aurral
    .prepare("UPDATE library_tracks SET identity_key = ? WHERE id = ?")
    .run(`recording:${mbid(5)}`, holder.trackId);
  const dup = addTrack(aurral, { title: "Dup", artist: "X", path: "/m/dup.flac" });
  const disagree = addTrack(aurral, { title: "Two files", artist: "X", path: "/m/d1.flac" });
  aurral
    .prepare(
      "INSERT INTO library_media_files (track_id, source, path, created_at, updated_at) VALUES (?, 'library', '/m/d2.flac', 1, 1)",
    )
    .run(disagree.trackId);
  const fine = addTrack(aurral, { title: "Fine", artist: "X", path: "/m/fine.flac" });
  addBeetsEntry(fork, { path: "/m/dup.flac", recordingMbid: mbid(5) });
  addBeetsEntry(fork, { path: "/m/d1.flac", recordingMbid: mbid(6) });
  addBeetsEntry(fork, { path: "/m/d2.flac", recordingMbid: mbid(7) });
  addBeetsEntry(fork, { path: "/m/fine.flac", recordingMbid: mbid(8) });

  const preview = previewIdCorrection(fork, aurral, {
    overwrite: false,
    albums: false,
    artists: false,
  });
  assert.equal(preview.summary.tracks, 1);
  assert.equal(preview.summary.conflicts, 2);
  assert.ok(
    preview.conflicts.some(
      (conflict) => conflict.id === dup.trackId && /already has/.test(conflict.reason),
    ),
  );
  assert.ok(preview.conflicts.some((conflict) => conflict.id === disagree.trackId));

  aurral.prepare("UPDATE library_tracks SET mbid = ? WHERE id = ?").run(mbid(99), fine.trackId);
  const result = applyIdCorrection(fork, aurral, { runId: preview.runId, hash: preview.hash });
  assert.equal(result.status, "stale");
  assert.equal(trackRow(aurral, fine.trackId)?.mbid, mbid(99));
});

test("path fix: /run/media/user/Music -> /mnt/music with conflicts, apply and revert", () => {
  const aurral = fixtureAurralDb();
  const fork = fixtureForkDb();
  addTrack(aurral, { title: "A", artist: "X", path: "/run/media/user/Music/X/a.flac" });
  addTrack(aurral, { title: "B", artist: "X", path: "/run/media/user/Music/X/b.flac" });
  addTrack(aurral, { title: "B2", artist: "X", path: "/mnt/music/X/b.flac" });
  addTrack(aurral, { title: "Other", artist: "X", path: "/run/media/user/Musical/c.flac" });
  assert.throws(() => parsePathFixOptions({ from: "relative", to: "/mnt" }), ChangeRunError);
  const options = parsePathFixOptions({ from: "/run/media/user/Music/", to: "/mnt/music" });
  const preview = previewPathFix(fork, aurral, options);
  assert.deepEqual(preview.summary, { matched: 2, changes: 1, conflicts: 1, onDisk: null });
  const applied = applyPathFix(fork, aurral, { runId: preview.runId, hash: preview.hash });
  assert.equal(applied.status, "applied");
  const paths = () =>
    aurral
      .prepare<[], { path: string }>("SELECT path FROM library_media_files ORDER BY id")
      .all()
      .map((row) => row.path);
  assert.deepEqual(paths(), [
    "/mnt/music/X/a.flac",
    "/run/media/user/Music/X/b.flac",
    "/mnt/music/X/b.flac",
    "/run/media/user/Musical/c.flac",
  ]);
  revertPathFix(fork, aurral, applied.runId);
  assert.equal(paths()[0], "/run/media/user/Music/X/a.flac");
  assert.throws(() => revertPathFix(fork, aurral, applied.runId), ChangeRunError);
});

test("scan exclusion: quarantine folder always; Beets folders only when opted in", () => {
  const fork = fixtureForkDb();
  const upstream = (file: string) => file.endsWith(".tmp");
  assert.equal(
    forkScanExclusion(upstream, fork),
    upstream,
    "nothing configured = upstream function unchanged",
  );
  writeForkSetting(fork, "cleanVersion", {
    fileQuarantine: { enabled: true, folder: "/mnt/music/.q" },
  });
  const withQuarantine = forkScanExclusion(upstream, fork);
  assert.equal(withQuarantine("/mnt/music/.q/a.flac"), true);
  assert.equal(withQuarantine("/mnt/music/BigD/a.flac"), false);
  assert.equal(withQuarantine("/x/y.tmp"), true);
  updateBeetsSource(fork, {
    enabled: true,
    settings: {
      ...DEFAULT_BEETS_SOURCE_SETTINGS,
      excludeBeetsFolders: true,
      beetsFolders: ["/mnt/music/BigD"],
    },
  });
  const withBeets = forkScanExclusion(upstream, fork);
  assert.equal(withBeets("/mnt/music/BigD/a.flac"), true);
  assert.equal(withBeets("/mnt/music/BigDeal/a.flac"), false);
  assert.equal(
    forkScanExclusion(upstream, null)("/mnt/music/BigD/a.flac"),
    false,
    "no fork.db = upstream only",
  );
});

test("cleanup and playlist hooks: Beets-identified files keep their tags; hidden clean copies stay out", () => {
  const fork = fixtureForkDb();
  addBeetsEntry(fork, { path: "/m/beets.flac", recordingMbid: mbid(1) });
  addBeetsEntry(fork, { path: "/m/maybe.flac", identified: false });
  assert.equal(forkCleanupSkipsTagFill("/m/beets.flac", fork), true);
  assert.equal(forkCleanupSkipsTagFill("/m/maybe.flac", fork), false);
  assert.equal(forkCleanupSkipsTagFill("/m/beets.flac", null), false);
  fork
    .prepare(
      "INSERT INTO fork_clean_quarantine (track_id, path, run_id, mode, confidence) VALUES (7, '/m/clean.flac', 1, 'hidden', 'high'), (8, '/m/flag.flac', 1, 'flag', 'low')",
    )
    .run();
  assert.equal(forkCleanupSkipsFile("/m/clean.flac", fork), true);
  assert.equal(forkCleanupSkipsFile("/m/flag.flac", fork), false);
  const filtered = forkFilterPlaylistTracks(
    ["a", "b", "c"],
    [{ libraryTrackId: 7 }, { libraryTrackId: 8 }, undefined],
    fork,
  );
  assert.deepEqual(filtered.tracks, ["b", "c"]);
  assert.deepEqual(filtered.links, [{ libraryTrackId: 8 }, undefined]);
});
