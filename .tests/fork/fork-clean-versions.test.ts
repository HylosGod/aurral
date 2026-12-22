// Clean-version stripping: detection signals, false positives, version types,
// and the store's preview/apply/revert including the optional file quarantine
// (temp dirs only; nothing is ever deleted).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { writeForkSetting } from "../../backend/fork/db/forkSettings.ts";
import {
  detectCleanVersions,
  explicitValueFrom,
  normalizeVersionTitle,
  titleNamesClean,
  type VersionTrack,
} from "../../backend/fork/policies/cleanVersion.ts";
import {
  moveIntoQuarantine,
  quarantineTarget,
} from "../../backend/fork/policies/cleanVersionPurge.ts";
import {
  applyCleanVersions,
  listQuarantine,
  previewCleanVersions,
  revertCleanVersions,
} from "../../backend/fork/policies/cleanVersionStore.ts";
import {
  effectiveVersionType,
  parseVersionTypeSettings,
} from "../../backend/fork/policies/explicitFilter.ts";
import { forkFilterPlaylistTracks } from "../../backend/fork/outsideIndex/scanHooks.ts";
import { makeTempDir } from "./beetsFixture.ts";
import {
  addBeetsEntry,
  addPlaylistEntry,
  addTrack,
  fixtureAurralDb,
  fixtureForkDb,
} from "./libraryFixture.ts";

let nextId = 1;
const track = (patch: Partial<VersionTrack> & { title: string }): VersionTrack => ({
  id: nextId++,
  artist: "Artist",
  album: "Album",
  durationMs: 200_000,
  path: null,
  versionFields: [],
  flags: [],
  versionType: "explicitOnly",
  ...patch,
});
const detect = (tracks: VersionTrack[], includeMedium = false) =>
  detectCleanVersions(tracks, { durationToleranceMs: 4000, includeMedium });

test("title markers normalize away; songs named Clean are recognized", () => {
  assert.equal(normalizeVersionTitle("Money (Clean Version)"), normalizeVersionTitle("Money"));
  assert.equal(normalizeVersionTitle("Money [Radio Edit]"), normalizeVersionTitle("Money"));
  assert.equal(normalizeVersionTitle("Money - Clean"), normalizeVersionTitle("Money"));
  assert.equal(titleNamesClean("Clean"), true);
  assert.equal(titleNamesClean("Money (Clean)"), false);
});

test("explicit flags from Deezer, Spotify, Beets and file tags", () => {
  assert.equal(explicitValueFrom("Deezer explicit_content_lyrics", 3)?.value, "clean");
  assert.equal(explicitValueFrom("Deezer explicit_content_lyrics", 1)?.value, "explicit");
  assert.equal(explicitValueFrom("Deezer explicit_content_lyrics", 2), null);
  assert.equal(explicitValueFrom("Spotify explicit", true)?.value, "explicit");
  assert.equal(explicitValueFrom("file advisory tag", "2")?.value, "clean");
  assert.equal(explicitValueFrom("file advisory tag", "4")?.value, "explicit");
  assert.equal(explicitValueFrom("Beets explicit", "edited")?.value, "clean");
  assert.equal(explicitValueFrom("x", ""), null);
});

test("pairs: clean title next to an explicit copy is high confidence and auto-selected", () => {
  const explicit = track({ title: "Money", flags: [{ source: "Deezer", value: "explicit" }] });
  const clean = track({ title: "Money (Clean)", durationMs: 201_000 });
  const [candidate] = detect([explicit, clean]);
  assert.equal(candidate?.trackId, clean.id);
  assert.equal(candidate?.confidence, "high");
  assert.equal(candidate?.autoSelect, true);
  assert.equal(candidate?.pairedWith, explicit.id);
  assert.ok(candidate?.reasons.some((reason) => /pairs with/.test(reason)));
});

test("duration tolerance and disambiguation/flag-only evidence", () => {
  const explicit = track({ title: "Song", flags: [{ source: "Spotify", value: "explicit" }] });
  const far = track({ title: "Song (Radio Edit)", durationMs: 150_000 });
  const [unpaired] = detect([explicit, far]);
  assert.equal(unpaired?.pairedWith, null);
  assert.equal(unpaired?.autoSelect, false);
  assert.equal(unpaired?.review, true);

  const disamb = track({ title: "Track", versionFields: ["clean version"] });
  const disambExplicit = track({
    title: "Track",
    flags: [{ source: "file advisory tag", value: "explicit" }],
  });
  assert.equal(detect([disamb, disambExplicit])[0]?.trackId, disamb.id);

  // A bare "not explicit" flag only counts beside an explicit partner.
  const lonelyNotExplicit = track({
    title: "Alone",
    flags: [{ source: "Deezer", value: "notExplicit" }],
  });
  assert.deepEqual(detect([lonelyNotExplicit]), []);
  const partner = track({ title: "Pair", flags: [{ source: "Deezer", value: "explicit" }] });
  const weak = track({ title: "Pair", flags: [{ source: "Deezer", value: "notExplicit" }] });
  const [weakCandidate] = detect([partner, weak]);
  assert.equal(weakCandidate?.trackId, weak.id);
  assert.equal(weakCandidate?.confidence, "medium");
  assert.equal(weakCandidate?.autoSelect, false);
  assert.equal(detect([partner, weak], true)[0]?.autoSelect, true);
});

test("false positives: a song titled Clean and clean-only releases stay in review", () => {
  const named = track({ title: "Clean", flags: [{ source: "Deezer", value: "clean" }] });
  const namedExplicit = track({ title: "Clean", flags: [{ source: "Deezer", value: "explicit" }] });
  const [candidate] = detect([named, namedExplicit]);
  assert.equal(candidate?.review, true);
  assert.equal(candidate?.autoSelect, false);
  const cleanOnly = track({ title: "Solo (Clean)" });
  const [only] = detect([cleanOnly]);
  assert.equal(only?.review, true);
  assert.equal(only?.autoSelect, false);
  assert.ok(only?.reasons.some((reason) => /clean-only/.test(reason)));
});

test("version types: Clean only targets explicit copies; Both only flags", () => {
  const explicit = track({
    title: "Hit",
    flags: [{ source: "Deezer", value: "explicit" }],
    versionType: "cleanOnly",
  });
  const clean = track({ title: "Hit (Clean)", versionType: "cleanOnly" });
  const [candidate] = detect([explicit, clean]);
  assert.equal(candidate?.trackId, explicit.id);
  assert.equal(candidate?.unwanted, "explicit");
  const both = detect([
    track({ title: "B", flags: [{ source: "Deezer", value: "explicit" }], versionType: "both" }),
    track({ title: "B (Clean)", versionType: "both" }),
  ]);
  assert.equal(both[0]?.autoSelect, false);
  const settings = parseVersionTypeSettings({
    global: "explicitOnly",
    byArtist: { drake: "cleanOnly" },
    byGenre: { gospel: "both" },
  });
  assert.equal(effectiveVersionType(settings, { artistKeys: ["Drake"], genres: [] }), "cleanOnly");
  assert.equal(effectiveVersionType(settings, { artistKeys: ["X"], genres: ["Gospel"] }), "both");
  assert.equal(
    effectiveVersionType(parseVersionTypeSettings(null), { artistKeys: [], genres: [] }),
    "explicitOnly",
  );
});

test("quarantine moves stay inside the folder and refuse overwrites", () => {
  const root = makeTempDir("fork-q-");
  assert.equal(
    quarantineTarget(join(root, "q"), join(root, "lib/A/x.flac"), join(root, "lib")),
    join(root, "q/A/x.flac"),
  );
  mkdirSync(join(root, "lib/A"), { recursive: true });
  writeFileSync(join(root, "lib/A/x.flac"), "x");
  mkdirSync(join(root, "q/A"), { recursive: true });
  writeFileSync(join(root, "q/A/x.flac"), "already");
  assert.throws(
    () => moveIntoQuarantine(join(root, "q"), join(root, "lib/A/x.flac"), join(root, "lib")),
    /overwrite/,
  );
  assert.ok(existsSync(join(root, "lib/A/x.flac")));
});

function cleanFixture() {
  const aurral = fixtureAurralDb();
  const fork = fixtureForkDb();
  const lib = makeTempDir("fork-clean-lib-");
  mkdirSync(join(lib, "Artist"), { recursive: true });
  const explicitPath = join(lib, "Artist/money.flac");
  const cleanPath = join(lib, "Artist/money-clean.flac");
  writeFileSync(explicitPath, "e");
  writeFileSync(cleanPath, "c");
  const explicit = addTrack(aurral, { title: "Money", artist: "Artist", path: explicitPath });
  const clean = addTrack(aurral, {
    title: "Money (Clean)",
    artist: "Artist",
    path: cleanPath,
    durationMs: 201_000,
  });
  const named = addTrack(aurral, {
    title: "Clean",
    artist: "Other",
    path: join(lib, "clean-song.flac"),
  });
  addPlaylistEntry(aurral, clean.trackId, "m1");
  addPlaylistEntry(aurral, explicit.trackId, "m2");
  addBeetsEntry(fork, { path: explicitPath, flex: { itunesadvisory: "1" } });
  return { aurral, fork, lib, explicit, clean, named, cleanPath };
}

const reader = (values: Record<string, string>) => (file: string) =>
  Promise.resolve(values[file] ?? null);

test("store: remove from playlists, then revert puts the entries back", async () => {
  const { aurral, fork, explicit, clean } = cleanFixture();
  const preview = await previewCleanVersions(
    fork,
    aurral,
    {
      action: "removeFromPlaylists",
      includeMedium: false,
      include: [],
      exclude: [],
      moveFiles: false,
    },
    { reader: reader({}) },
  );
  const selected = preview.candidates
    .filter((candidate) => candidate.selected)
    .map((candidate) => candidate.trackId);
  assert.deepEqual(selected, [clean.trackId]);
  assert.ok(
    preview.candidates
      .find((candidate) => candidate.trackId === clean.trackId)
      ?.reasons.some((reason) => /Beets itunesadvisory/.test(reason)),
  );
  const applied = applyCleanVersions(fork, aurral, { runId: preview.runId, hash: preview.hash });
  assert.equal(applied.status, "applied");
  const rows = () =>
    aurral
      .prepare<[], { library_track_id: number }>(
        "SELECT library_track_id FROM playlist_tracks ORDER BY position",
      )
      .all()
      .map((row) => row.library_track_id);
  assert.deepEqual(rows(), [explicit.trackId]);
  assert.equal(listQuarantine(fork)[0]?.mode, "hidden");
  assert.deepEqual(
    forkFilterPlaylistTracks(["x"], [{ libraryTrackId: clean.trackId }], fork).tracks,
    [],
  );
  // A rescan of candidates skips held-back tracks.
  const again = await previewCleanVersions(
    fork,
    aurral,
    { action: "flag", includeMedium: false, include: [], exclude: [], moveFiles: false },
    { reader: reader({}) },
  );
  assert.ok(!again.candidates.some((candidate) => candidate.trackId === clean.trackId));
  revertCleanVersions(fork, aurral, applied.runId);
  assert.deepEqual(rows().sort(), [explicit.trackId, clean.trackId].sort());
  assert.equal(listQuarantine(fork).length, 0);
});

test("store: hide unmonitors; user picks change the selection; stale previews are refused", async () => {
  const { aurral, fork, clean, named } = cleanFixture();
  const request = {
    action: "hide" as const,
    includeMedium: false,
    include: [named.trackId],
    exclude: [clean.trackId],
    moveFiles: false,
  };
  const preview = await previewCleanVersions(fork, aurral, request, { reader: reader({}) });
  assert.deepEqual(
    preview.candidates.filter((c) => c.selected).map((c) => c.trackId),
    [],
  );
  const pickClean = await previewCleanVersions(
    fork,
    aurral,
    { ...request, include: [], exclude: [] },
    { reader: reader({}) },
  );
  aurral
    .prepare("UPDATE library_tracks SET title = 'Money (Clean Edit)' WHERE id = ?")
    .run(clean.trackId);
  const stale = applyCleanVersions(fork, aurral, { runId: pickClean.runId, hash: pickClean.hash });
  assert.equal(stale.status, "stale");
  aurral
    .prepare("UPDATE library_tracks SET title = 'Money (Clean)' WHERE id = ?")
    .run(clean.trackId);
  const fresh = await previewCleanVersions(
    fork,
    aurral,
    { ...request, include: [], exclude: [] },
    { reader: reader({}) },
  );
  applyCleanVersions(fork, aurral, { runId: fresh.runId, hash: fresh.hash });
  const monitored = aurral.prepare<[number], { monitored: number }>(
    "SELECT monitored FROM library_tracks WHERE id = ?",
  );
  assert.equal(monitored.get(clean.trackId)?.monitored, 0);
  revertCleanVersions(fork, aurral, fresh.runId);
  assert.equal(monitored.get(clean.trackId)?.monitored, 1);
});

test("store: file quarantine is opt-in, moves within the folder, and revert moves back", async () => {
  const { aurral, fork, lib, clean, cleanPath } = cleanFixture();
  const request = {
    action: "hide" as const,
    includeMedium: false,
    include: [],
    exclude: [],
    moveFiles: true,
  };
  await assert.rejects(
    previewCleanVersions(fork, aurral, request, { reader: reader({}) }),
    /quarantine/,
  );
  const folder = join(lib, ".clean-quarantine");
  writeForkSetting(fork, "cleanVersion", { fileQuarantine: { enabled: true, folder } });
  const preview = await previewCleanVersions(fork, aurral, request, {
    reader: reader({ [cleanPath]: "2" }),
  });
  assert.ok(preview.summary.filesRead >= 1);
  const applied = applyCleanVersions(
    fork,
    aurral,
    { runId: preview.runId, hash: preview.hash },
    { libraryRoot: lib },
  );
  assert.equal(applied.status, "applied");
  const moved = join(folder, "Artist/money-clean.flac");
  assert.ok(existsSync(moved));
  assert.ok(!existsSync(cleanPath));
  const path = aurral.prepare<[number], { path: string }>(
    "SELECT path FROM library_media_files WHERE track_id = ?",
  );
  assert.equal(path.get(clean.trackId)?.path, moved);
  const reverted = revertCleanVersions(fork, aurral, applied.runId);
  assert.equal(reverted.filesRestored, 1);
  assert.ok(existsSync(cleanPath));
  assert.equal(path.get(clean.trackId)?.path, cleanPath);
});
