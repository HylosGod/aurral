import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { voiceQueryVariants } from "../../frontend/src/utils/voiceQuery.ts";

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
