// Known-bad artists from the user's library, used by fork tests (with faked
// providers; never hit live services in tests, per AGENTS.md rule 5).

export const FORK_TEST_CASES = [
  {
    artistName: "Sticky Fingerz",
    failureMode: "emptyCatalog",
    musicbrainzArtistId: "b631622d-209b-40e8-9fe1-f5a8bcf70d6c",
    expectedTracks: ["I Am Money", "Get It Up"],
    notes:
      "Appears in Aurral search but MB has 0 albums/recordings. Deezer lists the artist with 0 albums. Both songs believed to be on one album.",
  },
  {
    artistName: "Crime Affiliates",
    failureMode: "missingArtist",
    musicbrainzArtistId: null,
    expectedTracks: [],
    notes: "No MusicBrainz entry at all. Deezer lists the group with 1 album.",
  },
] as const;
