import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  creditParts,
  resolveArtistCredit,
  type ArtistSearch,
} from "../../backend/fork/metadata/artistCreditResolution.ts";

const searchFrom =
  (answers: Record<string, Record<string, string[]>>): ArtistSearch =>
  async (query) =>
    Object.entries(answers[query] ?? {}).map(([providerId, names]) => ({ providerId, names }));

test("credit parts split explicit collaborations but keep one-comma names", () => {
  assert.deepEqual(creditParts("Kanye West & Jay-Z"), ["Kanye West", "Jay-Z"]);
  assert.deepEqual(creditParts("Masego & Devin Morrison"), ["Masego", "Devin Morrison"]);
  assert.deepEqual(creditParts("Tyler, The Creator"), ["Tyler, The Creator"]);
  assert.deepEqual(creditParts("Cordae and Anderson .Paak"), ["Cordae", "Anderson .Paak"]);
});

test("a full credit known to several providers stays one group artist", async () => {
  const result = await resolveArtistCredit(
    "Earth, Wind & Fire",
    searchFrom({
      "Earth, Wind & Fire": {
        musicbrainz: ["Earth, Wind & Fire"],
        discogs: ["Earth, Wind & Fire"],
      },
      Earth: { musicbrainz: ["Earth"] },
      Wind: { musicbrainz: ["Wind"] },
      Fire: { musicbrainz: ["Fire"] },
    }),
  );

  assert.equal(result.recommendation, "group");
  assert.equal(result.owner, "Earth, Wind & Fire");
  assert.deepEqual(result.catalogs, ["Earth, Wind & Fire"]);
  assert.equal(result.albumHandling, "singleArtist");
});

test("when only the parts exist it is a collaboration owned by the lead", async () => {
  const result = await resolveArtistCredit(
    "Kanye West & Jay-Z",
    searchFrom({
      "Kanye West": { musicbrainz: ["Kanye West"], deezer: ["Kanye West"] },
      "Jay-Z": { musicbrainz: ["JAY-Z"], deezer: ["Jay-Z"] },
    }),
  );

  assert.equal(result.recommendation, "collaboration");
  assert.equal(result.owner, "Kanye West");
  assert.deepEqual(result.catalogs, ["Kanye West", "Jay-Z"]);
  assert.equal(result.albumHandling, "bothArtists");
});

test("a full match plus every part is left for review, not guessed", async () => {
  const result = await resolveArtistCredit(
    "Masego & Devin Morrison",
    searchFrom({
      "Masego & Devin Morrison": { musicbrainz: ["Masego & Devin Morrison"] },
      Masego: { musicbrainz: ["Masego"] },
      "Devin Morrison": { musicbrainz: ["Devin Morrison"] },
    }),
  );

  assert.equal(result.recommendation, "review");
  assert.equal(result.owner, null);
  assert.deepEqual(result.catalogs, []);
  assert.equal(result.albumHandling, "needsReview");
});

test("provider errors are reported but do not stop the other votes", async () => {
  const result = await resolveArtistCredit("Masego & Devin Morrison", async (query) => {
    if (query === "Masego & Devin Morrison") {
      return [{ providerId: "deezer", names: [], error: "timed out" }];
    }
    if (query === "Masego") return [{ providerId: "musicbrainz", names: ["Masego"] }];
    return [{ providerId: "musicbrainz", names: ["Devin Morrison"] }];
  });

  assert.equal(result.recommendation, "collaboration");
  assert.equal(result.providers.find((entry) => entry.providerId === "deezer")?.error, "timed out");
});
