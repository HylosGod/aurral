import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  albumQueryParts,
  matchesAlbum,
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

test("spoken numbers are also tried as digits, before dropping 'by'", () => {
  assert.deepEqual(voiceQueryVariants("one on a one"), ["one on a one", "1 on a 1"]);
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
