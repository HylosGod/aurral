// Release-type gate: automated grabs follow the user's monitoring rules
// (no compilations/live/DJ mixes), user-initiated work is never gated.
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { MonitorRules } from "../../backend/services/monitoring.ts";
import {
  isAutomatedGrabJob,
  releaseBlockForAutomated,
  releaseTypeBlockReason,
} from "../../backend/services/releaseTypeGate.ts";

const rules: MonitorRules = {
  catalog: "all",
  sinceYear: null,
  latestCount: 1,
  newReleases: true,
  types: ["album", "ep", "single"],
  extraTypes: ["soundtrack", "remix", "mixtape/street"],
  edition: "expanded",
  topTracks: 0,
};

test("disallowed secondary types block automated grabs", () => {
  assert.match(
    releaseTypeBlockReason({ type: "Album", secondaryTypes: ["Compilation"] }, rules) ?? "",
    /Compilation.*not downloaded automatically/,
  );
  assert.match(
    releaseTypeBlockReason({ type: "Album", secondaryTypes: ["Live"] }, rules) ?? "",
    /Live.*not downloaded automatically/,
  );
  assert.match(
    releaseTypeBlockReason({ type: "Album", secondaryTypes: ["DJ-mix"] }, rules) ?? "",
    /DJ-mix.*not downloaded automatically/,
  );
  assert.match(
    releaseTypeBlockReason({ type: "Album", secondaryTypes: ["Demo"] }, rules) ?? "",
    /Demo.*not downloaded automatically/,
  );
});

test("allowed extras and primary types pass", () => {
  assert.equal(releaseTypeBlockReason({ type: "Album", secondaryTypes: ["Soundtrack"] }, rules), null);
  assert.equal(releaseTypeBlockReason({ type: "Single", secondaryTypes: ["Remix"] }, rules), null);
  assert.equal(releaseTypeBlockReason({ type: "EP", secondaryTypes: ["Mixtape/Street"] }, rules), null);
  assert.equal(releaseTypeBlockReason({ type: "Album", secondaryTypes: [] }, rules), null);
});

test("primary type blocks only when known and disallowed", () => {
  const strictRules: MonitorRules = { ...rules, types: ["album", "ep"] };
  assert.match(
    releaseTypeBlockReason({ type: "Single", secondaryTypes: [] }, strictRules) ?? "",
    /Single.*not downloaded automatically/,
  );
  assert.equal(releaseTypeBlockReason({ type: null, secondaryTypes: [] }, strictRules), null);
  assert.equal(
    releaseTypeBlockReason({ type: null, secondaryTypes: ["Soundtrack"] }, strictRules),
    null,
  );
});

test("automated predicate: only automated causes, never manual paths", () => {
  for (const kind of ["monitoring", "missing", "playlist", "flow", "upgrade"])
    assert.equal(isAutomatedGrabJob({ causeKind: kind }), true, kind);
  assert.equal(isAutomatedGrabJob({ causeKind: "request" }), false);
  assert.equal(isAutomatedGrabJob({ causeKind: null }), false);
  assert.equal(isAutomatedGrabJob({ causeKind: undefined }), false);
  assert.equal(
    isAutomatedGrabJob({ causeKind: "monitoring", manualReplacementSearch: true }),
    false,
  );
  assert.equal(isAutomatedGrabJob({ causeKind: "playlist", manualSelection: true }), false);
  assert.equal(isAutomatedGrabJob({ causeKind: "upgrade", albumResearch: true }), false);
});

test("automated gate combines cause, classification and rules", () => {
  const job = { albumMbid: "group-1", artistMbid: null, manualReplacementSearch: false };
  const compilationManifest = {
    type: "Album",
    secondaryTypes: ["Compilation"],
  } as Parameters<typeof releaseBlockForAutomated>[2];
  assert.match(
    releaseBlockForAutomated(job, "playlist", compilationManifest) ?? "",
    /Compilation.*not downloaded automatically/,
  );
  assert.equal(releaseBlockForAutomated(job, "request", compilationManifest), null);
  assert.equal(
    releaseBlockForAutomated(
      job,
      "playlist",
      { type: "Album", secondaryTypes: [] } as Parameters<typeof releaseBlockForAutomated>[2],
    ),
    null,
  );
  assert.equal(releaseBlockForAutomated({ ...job, albumMbid: null }, "playlist", compilationManifest), null);
});
