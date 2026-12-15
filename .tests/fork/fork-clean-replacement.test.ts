// Flagged clean versions replace themselves: verified explicit twins hold
// the clean copy back, otherwise an explicit-only download search starts.
// Fixture DBs + temp files only; download starter/checker injected.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { IAudioMetadata } from "music-metadata";
import { audioMetadata } from "../download/fixtures.ts";
import { readForkSetting } from "../../backend/fork/db/forkSettings.ts";
import {
  applyCleanVersions,
  listQuarantine,
  previewCleanVersions,
  revertCleanVersions,
} from "../../backend/fork/policies/cleanVersionStore.ts";
import { processPendingCleanReplacements } from "../../backend/fork/policies/cleanReplacementProcessor.ts";
import {
  hasCleanVersionMarker,
  stripCleanVersionMarkers,
} from "../../backend/services/trackMatching/semanticPolicy.ts";
import { buildTrackRequest } from "../../backend/services/trackMatching/trackIdentity.ts";
import {
  validateDownloadedTrackFile,
  POST_DOWNLOAD_DECISIONS,
} from "../../backend/services/trackMatching/index.ts";
import { makeTempDir } from "./beetsFixture.ts";
import {
  addBeetsEntry,
  addPlaylistEntry,
  addTrack,
  fixtureAurralDb,
  fixtureForkDb,
} from "./libraryFixture.ts";

const reader = async () => null;

function replacementFixture({ explicitDurationMs = 200_000, withExplicit = true } = {}) {
  const aurral = fixtureAurralDb();
  const fork = fixtureForkDb();
  const lib = makeTempDir("fork-clean-replace-lib-");
  mkdirSync(join(lib, "Artist"), { recursive: true });
  const cleanPath = join(lib, "Artist/money-clean.flac");
  writeFileSync(cleanPath, "c");
  const clean = addTrack(aurral, {
    title: "Money (Clean)",
    artist: "Artist",
    path: cleanPath,
    durationMs: 201_000,
  });
  let explicit: ReturnType<typeof addTrack> | null = null;
  if (withExplicit) {
    const explicitPath = join(lib, "Artist/money.flac");
    writeFileSync(explicitPath, "e");
    explicit = addTrack(aurral, {
      title: "Money",
      artist: "Artist",
      path: explicitPath,
      durationMs: explicitDurationMs,
    });
    addBeetsEntry(fork, { path: explicitPath, flex: { itunesadvisory: "1" } });
    addPlaylistEntry(aurral, explicit.trackId, "m2");
  }
  addPlaylistEntry(aurral, clean.trackId, "m1");
  return { aurral, fork, lib, clean, explicit, cleanPath };
}

async function flagClean(fx: ReturnType<typeof replacementFixture>, forceInclude = false) {
  const preview = await previewCleanVersions(
    fx.fork,
    fx.aurral,
    {
      action: "flag",
      includeMedium: false,
      include: forceInclude ? [fx.clean.trackId] : [],
      exclude: [],
      moveFiles: false,
    },
    { reader },
  );
  const applied = applyCleanVersions(fx.fork, fx.aurral, { runId: preview.runId, hash: preview.hash }, {
    libraryRoot: fx.lib,
  });
  assert.equal(applied.status, "applied");
  assert.equal(listQuarantine(fx.fork)[0]?.mode, "flag");
  return applied.runId;
}

function monitored(aurral: ReturnType<typeof fixtureAurralDb>, trackId: number) {
  return aurral
    .prepare<[number], { monitored: number }>("SELECT monitored FROM library_tracks WHERE id = ?")
    .get(trackId)?.monitored;
}

function playlistTrackIds(aurral: ReturnType<typeof fixtureAurralDb>) {
  return aurral
    .prepare<[], { library_track_id: number }>(
      "SELECT library_track_id FROM playlist_tracks ORDER BY position",
    )
    .all()
    .map((row) => row.library_track_id);
}

test("verified twin: clean copy held back and quarantined; revert restores it", async () => {
  const fx = replacementFixture();
  const runId = await flagClean(fx);
  const clean = fx.clean;
  assert.ok(fx.explicit);

  const dry = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    dryRun: true,
    startReplacement: async () => {
      throw new Error("dry run must not start downloads");
    },
  });
  assert.deepEqual(
    dry.outcomes.map((o) => o.action),
    ["would_replace_twin"],
  );
  assert.ok(existsSync(fx.cleanPath));
  assert.equal(listQuarantine(fx.fork)[0]?.replacementStatus, "pending");
  assert.equal(readForkSetting(fx.fork, "cleanVersion").fileQuarantine.enabled, false);

  const pass = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    startReplacement: async () => {
      throw new Error("twin path must not start downloads");
    },
  });
  assert.deepEqual(
    pass.outcomes.map((o) => o.action),
    ["replaced_twin"],
  );
  const held = listQuarantine(fx.fork)[0];
  assert.equal(held?.mode, "hidden");
  assert.equal(held?.replacementStatus, "replaced_twin");
  assert.equal(held?.replacementTrackId, fx.explicit.trackId);
  assert.equal(monitored(fx.aurral, clean.trackId), 0);
  assert.deepEqual(playlistTrackIds(fx.aurral), [fx.explicit.trackId]);
  const movedPath = join(fx.lib, "quarantine-clean/Artist/money-clean.flac");
  assert.ok(existsSync(movedPath));
  assert.equal(existsSync(fx.cleanPath), false);
  const mediaPath = fx.aurral
    .prepare<[number], { path: string }>("SELECT path FROM library_media_files WHERE track_id = ?")
    .get(clean.trackId)?.path;
  assert.equal(mediaPath, movedPath);
  assert.deepEqual(readForkSetting(fx.fork, "cleanVersion").fileQuarantine, {
    enabled: true,
    folder: join(fx.lib, "quarantine-clean"),
  });

  // Idempotent: a second pass leaves the resolved row alone.
  const again = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
  });
  assert.deepEqual(again.outcomes, []);

  // Reverting the flagging run restores file, playlists and monitoring.
  revertCleanVersions(fx.fork, fx.aurral, runId);
  assert.ok(existsSync(fx.cleanPath));
  assert.equal(existsSync(movedPath), false);
  assert.equal(monitored(fx.aurral, clean.trackId), 1);
  assert.deepEqual(playlistTrackIds(fx.aurral).sort(), [clean.trackId, fx.explicit.trackId].sort());
  assert.equal(listQuarantine(fx.fork).length, 0);
});

test("unverified twin falls through to an explicit download search, then resolves", async () => {
  const fx = replacementFixture({ explicitDurationMs: 140_000 });
  await flagClean(fx, true);
  const started: number[] = [];
  const pass = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    startReplacement: async (trackId) => {
      started.push(trackId);
      return { state: "searching", jobId: "job-1" };
    },
  });
  assert.deepEqual(started, [fx.clean.trackId]);
  assert.deepEqual(
    pass.outcomes.map((o) => o.action),
    ["searching"],
  );
  const searching = listQuarantine(fx.fork)[0];
  assert.equal(searching?.replacementStatus, "searching");
  assert.equal(searching?.replacementJobId, "job-1");
  assert.equal(searching?.mode, "flag");
  assert.equal(monitored(fx.aurral, fx.clean.trackId), 1);
  assert.ok(existsSync(fx.cleanPath));

  const done = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    checkReplacement: async () => ({ state: "done" }),
  });
  assert.deepEqual(
    done.outcomes.map((o) => o.action),
    ["replaced_download"],
  );
  const resolved = listQuarantine(fx.fork)[0];
  assert.equal(resolved?.replacementStatus, "replaced_download");
  assert.equal(resolved?.mode, "flag");
  assert.equal(monitored(fx.aurral, fx.clean.trackId), 1);
  assert.ok(playlistTrackIds(fx.aurral).includes(fx.clean.trackId));

  // A forced run re-checks even a completed replacement (e.g. the swap
  // landed another copy of the clean audio from an unmarked listing).
  const recheck = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    trackIds: [fx.clean.trackId],
    startReplacement: async () => ({ state: "searching", jobId: "job-3" }),
  });
  assert.deepEqual(
    recheck.outcomes.map((o) => o.action),
    ["searching"],
  );
  const restarted = listQuarantine(fx.fork)[0];
  assert.equal(restarted?.replacementJobId, "job-3");
  assert.equal(restarted?.attempts, 2);
});

test("blocked starts stay blocked until forced; forced retry can start the search", async () => {
  const fx = replacementFixture({ withExplicit: false });
  await flagClean(fx, true);
  const blocked = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    startReplacement: async () => ({
      state: "blocked",
      detail: "This file is not Aurral-managed.",
    }),
  });
  assert.deepEqual(
    blocked.outcomes.map((o) => o.action),
    ["blocked"],
  );
  assert.equal(listQuarantine(fx.fork)[0]?.replacementStatus, "blocked");

  const skipped = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    startReplacement: async () => ({ state: "searching", jobId: "job-x" }),
  });
  assert.deepEqual(skipped.outcomes, []);

  const forced = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    trackIds: [fx.clean.trackId],
    startReplacement: async () => ({ state: "searching", jobId: "job-2" }),
  });
  assert.deepEqual(
    forced.outcomes.map((o) => o.action),
    ["searching"],
  );
  const row = listQuarantine(fx.fork)[0];
  assert.equal(row?.replacementJobId, "job-2");
  assert.equal(row?.attempts, 2);
});

test("same-title twin: provider-flagged clean copy with identical title still replaces", async () => {
  const fx = replacementFixture({ withExplicit: false });
  // Plain-title pair flagged by provider evidence (identical raw titles).
  const plainCleanPath = join(fx.lib, "Artist/plain-clean.flac");
  writeFileSync(plainCleanPath, "c");
  const plainClean = addTrack(fx.aurral, {
    title: "Plain Song",
    artist: "Artist",
    path: plainCleanPath,
    durationMs: 200_000,
  });
  const plainExplicitPath = join(fx.lib, "Artist/plain.flac");
  writeFileSync(plainExplicitPath, "e");
  const plainExplicit = addTrack(fx.aurral, {
    title: "Plain Song",
    artist: "Artist",
    path: plainExplicitPath,
    durationMs: 200_000,
  });
  addBeetsEntry(fx.fork, { path: plainCleanPath, flex: { itunesadvisory: "2" } });
  addBeetsEntry(fx.fork, { path: plainExplicitPath, flex: { itunesadvisory: "1" } });
  const preview = await previewCleanVersions(
    fx.fork,
    fx.aurral,
    {
      action: "flag",
      includeMedium: false,
      include: [plainClean.trackId],
      exclude: [],
      moveFiles: false,
    },
    { reader },
  );
  const applied = applyCleanVersions(
    fx.fork,
    fx.aurral,
    { runId: preview.runId, hash: preview.hash },
    { libraryRoot: fx.lib },
  );
  assert.equal(applied.status, "applied");
  const pass = await processPendingCleanReplacements({
    forkDb: fx.fork,
    aurralDb: fx.aurral,
    libraryRoot: fx.lib,
    trackIds: [plainClean.trackId],
    startReplacement: async () => {
      throw new Error("same-title twin path must not start downloads");
    },
  });
  assert.deepEqual(
    pass.outcomes.map((o) => o.action),
    ["replaced_twin"],
  );
  const row = listQuarantine(fx.fork).find((entry) => entry.trackId === plainClean.trackId);
  assert.equal(row?.replacementTrackId, plainExplicit.trackId);
  assert.equal(monitored(fx.aurral, plainClean.trackId), 0);
});

test("explicit markers: radio edits count; a song named Clean does not", () => {
  assert.equal(hasCleanVersionMarker("Money (Clean)"), true);
  assert.equal(hasCleanVersionMarker("Money (Radio Edit)"), true);
  assert.equal(hasCleanVersionMarker("Money - Radio Version"), true);
  assert.equal(hasCleanVersionMarker("Clean"), false);
  assert.equal(hasCleanVersionMarker("Money"), false);
  assert.equal(stripCleanVersionMarkers("Frontin’ (radio mix)"), "Frontin’");
  assert.equal(stripCleanVersionMarkers("Money - Clean Version"), "Money");
  assert.equal(stripCleanVersionMarkers("Clean"), "Clean");
  assert.equal(stripCleanVersionMarkers("Money (feat. Guest)"), "Money (feat. Guest)");
});

test("explicit replacement requests anchor on the base recording, not the clean edit", () => {
  const explicit = buildTrackRequest({
    trackName: "Frontin’ (radio mix)",
    durationMs: 236_587,
    requireExplicit: true,
  });
  assert.equal(explicit.trackName, "Frontin’");
  assert.equal(explicit.durationMs, 236_587);
  assert.equal(explicit.requireExplicit, true);
  assert.equal(explicit.explicitMustDifferInLength, true);
  assert.equal(
    buildTrackRequest({ trackName: "Money (Clean)", requireExplicit: true })
      .explicitMustDifferInLength,
    false,
  );
  assert.equal(
    buildTrackRequest({ trackName: "Frontin’ (radio mix)" }).explicitMustDifferInLength,
    false,
  );
  const ordinary = buildTrackRequest({
    trackName: "Frontin’ (radio mix)",
    durationMs: 236_587,
  });
  assert.equal(ordinary.trackName, "Frontin’ (radio mix)");
  assert.equal(ordinary.durationMs, 236_587);
  assert.equal(ordinary.requireExplicit, false);
});

function stubParsed(title: string, durationSec = 248): IAudioMetadata {
  return audioMetadata({
    common: { title, artist: "Daft Punk", album: "Random Access Memories", year: 2013 },
    format: {
      trackInfo: [],
      tagTypes: [],
      duration: durationSec,
      lossless: true,
      sampleRate: 44100,
      bitsPerSample: 16,
      bitrate: 900000,
    },
  });
}

const GET_LUCKY = {
  artistName: "Daft Punk",
  trackName: "Get Lucky",
  albumName: "Random Access Memories",
  releaseYear: 2013,
  trackNumber: 8,
  durationMs: 248000,
};

test("post-download: a clean-marked file fails an explicit replacement, manual picks still pass", async () => {
  const clean = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, requireExplicit: true, manualReplacementSearch: true, upgradeForJobId: "j1" },
    filePath: "/staging/Get Lucky (Clean).flac",
    source: "deemix",
    options: { parseFile: async () => stubParsed("Get Lucky (Clean)") },
  });
  assert.equal(clean.valid, false);
  assert.equal(clean.decision, POST_DOWNLOAD_DECISIONS.FAILED);
  assert.match(clean.reason ?? "", /explicit copy is required/);

  const explicit = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, requireExplicit: true, manualReplacementSearch: true, upgradeForJobId: "j1" },
    filePath: "/staging/Get Lucky.flac",
    source: "deemix",
    options: { parseFile: async () => stubParsed("Get Lucky") },
  });
  assert.equal(explicit.valid, true, JSON.stringify(explicit));

  const manual = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, requireExplicit: true },
    filePath: "/staging/Get Lucky (Clean).flac",
    source: "deemix",
    options: { parseFile: async () => stubParsed("Get Lucky (Clean)"), manualSelection: true },
  });
  assert.equal(manual.valid, true, JSON.stringify(manual));
});

test("post-download: a same-length landing fails when the clean source was a radio edit", async () => {
  const radioRequest = {
    ...GET_LUCKY,
    trackName: "Get Lucky (radio mix)",
    requireExplicit: true,
    manualReplacementSearch: true,
    upgradeForJobId: "j1",
  };
  const sameLength = await validateDownloadedTrackFile({
    request: radioRequest,
    filePath: "/staging/Get Lucky.flac",
    source: "slskd",
    options: { parseFile: async () => stubParsed("Get Lucky") },
  });
  assert.equal(sameLength.valid, false);
  assert.equal(sameLength.decision, POST_DOWNLOAD_DECISIONS.FAILED);
  assert.match(sameLength.reason ?? "", /same length as the clean radio edit/);

  // A longer landing (the album cut) is not failed by the length guard; it
  // may still land as held-for-review on duration evidence, which the
  // pipeline surfaces for approval rather than silently swapping.
  const longer = await validateDownloadedTrackFile({
    request: radioRequest,
    filePath: "/staging/Get Lucky.flac",
    source: "slskd",
    options: { parseFile: async () => stubParsed("Get Lucky", 273) },
  });
  assert.notEqual(longer.decision, POST_DOWNLOAD_DECISIONS.FAILED);
  assert.doesNotMatch(longer.reason ?? "", /same length/);
});
