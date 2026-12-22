import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  albumQueryParts,
  coreTrackTitle,
  matchesAlbum,
  normalizeVoiceText,
  primaryArtistName,
  scoreVoiceTrack,
  searchCandidates,
  voiceQueryVariants,
} from "../../frontend/src/utils/voiceQuery.ts";

test("a spoken title and artist keeps the literal query first, then drops 'by'", () => {
  assert.deepEqual(voiceQueryVariants("Crooked Smile by J Cole"), [
    "Crooked Smile by J Cole",
    "Crooked Smile J Cole",
  ]);
});

test("a leading play command is removed in the fallback queries", () => {
  assert.deepEqual(voiceQueryVariants("Play Crooked Smile by J Cole"), [
    "Play Crooked Smile by J Cole",
    "Crooked Smile by J Cole",
    "Crooked Smile J Cole",
  ]);
});

test("titles that contain 'by' still get their literal query first", () => {
  assert.deepEqual(voiceQueryVariants("  Play   Stand by Me "), [
    "Play Stand by Me",
    "Stand by Me",
    "Stand Me",
  ]);
});

test("empty speech produces no queries", () => {
  assert.deepEqual(voiceQueryVariants("   "), []);
});

test("shorthand and longhand spellings are both tried", () => {
  assert.ok(voiceQueryVariants("long text").includes("long txt"));
  assert.ok(voiceQueryVariants("long txt").includes("long text"));
  assert.equal(normalizeVoiceText("Long Txts"), normalizeVoiceText("long texts"));
  assert.equal(
    scoreVoiceTrack({ title: "long txts", artistName: "Lubalin" }, "long text").points,
    2,
  );
});

test("spoken numbers are also tried as digits, before dropping 'by'", () => {
  assert.deepEqual(voiceQueryVariants("one on a one"), ["one on a one", "1 on a 1"]);
});

test("provider credits reduce to a searchable title and lead artist", () => {
  assert.equal(coreTrackTitle("P.O.V."), "P.O.V.");
  assert.equal(coreTrackTitle("21 Questions (feat. Nate Dogg) [feat. Nate Dogg]"), "21 Questions");
  assert.equal(primaryArtistName("Clipse, Tyler, The Creator, Pusha T & Malice"), "Clipse");
  assert.equal(primaryArtistName("Tyler, The Creator"), "Tyler, The Creator");
  assert.equal(primaryArtistName("Bruno Mars"), "Bruno Mars");
  assert.equal(primaryArtistName("Masego & Devin Morrison"), "Masego");
  assert.equal(primaryArtistName("Cordae and Anderson .Paak"), "Cordae");
});

test("search candidates try lead, full credit, title, then each artist alone", () => {
  assert.deepEqual(
    searchCandidates({
      title: "Yamz",
      artistName: "Masego & Devin Morrison",
      libraryArtistName: "Masego & Devin Morrison",
    }),
    [
      { query: "Masego Yamz" },
      { query: "Masego & Devin Morrison Yamz" },
      { query: "Yamz" },
      { query: "Masego", artist: "Masego" },
      { query: "Masego & Devin Morrison", artist: "Masego & Devin Morrison" },
    ],
  );
  assert.deepEqual(
    searchCandidates({ title: "September", artistName: "Earth, Wind & Fire" }),
    [
      { query: "Earth, Wind September" },
      { query: "Earth, Wind & Fire September" },
      { query: "September" },
      { query: "Earth, Wind", artist: "Earth, Wind" },
      { query: "Earth, Wind & Fire", artist: "Earth, Wind & Fire" },
    ],
  );
  assert.deepEqual(searchCandidates({ title: "YN Alphabet", artistName: "THE VANEVERSE" }), [
    { query: "THE VANEVERSE YN Alphabet" },
    { query: "YN Alphabet" },
    { query: "THE VANEVERSE", artist: "THE VANEVERSE" },
  ]);
});

test("track scoring prefers an exact title, then an artist, and rejects unrelated rows", () => {
  const nipsey = { title: "1 of 1", artistName: "Nipsey Hussle feat. BH" };
  assert.deepEqual(scoreVoiceTrack(nipsey, "1 of 1"), { points: 3, exact: true });
  assert.deepEqual(scoreVoiceTrack({ title: "One of One", artistName: "Tee Grizzley" }, "one of one"), {
    points: 3,
    exact: true,
  });
  assert.equal(scoreVoiceTrack(nipsey, "one of one").points, 0);
  assert.deepEqual(scoreVoiceTrack({ title: "Foreword", artistName: "Tyler, The Creator" }, "Tyler the Creator"), {
    points: 2,
    exact: false,
  });
  assert.equal(
    scoreVoiceTrack({ title: "Foreword", artistName: "Tyler, The Creator" }, "Flower Boy").points,
    0,
  );
  assert.equal(
    scoreVoiceTrack(
      { title: "Longest Text Message", artistName: "Childish Gambino" },
      "long text",
    ).points,
    0,
  );
});

test("an album match needs the exact title and, when named, the artist", () => {
  const flowerBoy = albumQueryParts("Flower Boy by Tyler the Creator");
  assert.deepEqual(flowerBoy, { title: "Flower Boy", artist: "Tyler the Creator" });
  assert.equal(
    matchesAlbum({ title: "Flower Boy", artistName: "Tyler, The Creator" }, flowerBoy),
    true,
  );
  assert.equal(matchesAlbum({ title: "Flower Boy", artistName: "Prof" }, flowerBoy), false);
  assert.equal(
    matchesAlbum(
      { title: "Flower Boy", artistName: "Prof" },
      albumQueryParts("Flower Boy"),
    ),
    true,
  );
  assert.equal(
    matchesAlbum({ title: "Flower Boy (Deluxe)", artistName: "Tyler, The Creator" }, flowerBoy),
    false,
  );
});
