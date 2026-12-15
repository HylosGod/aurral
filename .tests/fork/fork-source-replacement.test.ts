// One-time "replace from source": the search is restricted to the chosen
// source, the origin candidate is denied only when re-searching that same
// source, and flagged clean tracks are forced explicit-only. The download
// tracker and library resolution are faked; currentSource behavior itself is
// covered by the album-source-grabs suite.
import assert from "node:assert/strict";
import { test, beforeEach, vi } from "vite-plus/test";

const hoisted = vi.hoisted(() => ({
  tracker: {
    addReplacementSearchJob: vi.fn(() => "job-9"),
    recordDeniedSource: vi.fn(() => true),
    getJob: vi.fn(() => ({ id: "job-9" })),
    enqueueDownloadPipeline: vi.fn(() => true),
    findActiveUpgradeJob: vi.fn(() => null),
    updateMetadata: vi.fn(() => undefined),
  },
  resolve: vi.fn((): unknown => null),
  credit: vi.fn(async (): Promise<unknown> => null),
  currentSource: vi.fn((): unknown => null),
  finalizeFailure: vi.fn(async () => undefined),
  flaggedRows: vi.fn((): unknown[] => []),
  updateState: vi.fn(() => true),
}));

vi.mock("../../backend/services/downloadJobs/downloadTracker.ts", () => ({
  downloadTracker: hoisted.tracker,
}));
vi.mock("../../backend/services/libraryTrackResearchService.ts", () => ({
  resolveAurralOwnedTrackJob: hoisted.resolve,
}));
vi.mock("../../backend/services/libraryAlbumResearchService.ts", () => ({
  currentSource: hoisted.currentSource,
}));
vi.mock("../../backend/services/downloadJobs/compilationCredit.ts", () => ({
  withCompilationCredit: hoisted.credit,
}));
vi.mock("../../backend/services/qualityUpgradeOutcome.ts", () => ({
  finalizeQualityUpgradeFailure: hoisted.finalizeFailure,
}));
vi.mock("../../backend/services/aurralHistoryService.ts", () => ({
  recordTrackJobQueued: () => undefined,
}));
vi.mock("../../backend/services/downloadSourceService.ts", () => ({
  getSourceLabel: (id: string) => id,
}));
vi.mock("../../backend/config/db-sqlite.ts", () => ({
  db: {
    prepare: () => ({
      get: () => ({ path: "/music/x.flac", size: 10, mtime_ms: 20 }),
    }),
  },
}));
vi.mock("../../backend/fork/db/forkDb.ts", () => ({
  getForkDb: () => ({}),
}));
vi.mock("../../backend/fork/policies/cleanVersionStore.ts", () => ({
  flaggedReplacementRows: hoisted.flaggedRows,
  updateReplacementState: hoisted.updateState,
}));

import {
  cleanReplaceLibraryTrack,
  replaceLibraryTrackFromSource,
} from "../../backend/services/libraryCleanReplacementService.ts";

const sourceJob = {
  id: "src-1",
  status: "done",
  finalPath: "/music/x.flac",
  trackName: "Money (Clean)",
  downloadSource: "slskd",
  remoteUsername: "user1",
  remoteFilename: "file.flac",
};
const origin = { source: "slskd", key: "user1\0file.flac" };

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.resolve.mockReturnValue(sourceJob);
  hoisted.credit.mockResolvedValue(sourceJob);
  hoisted.currentSource.mockReturnValue(origin);
  hoisted.tracker.addReplacementSearchJob.mockReturnValue("job-9");
  hoisted.tracker.enqueueDownloadPipeline.mockReturnValue(true);
  hoisted.tracker.findActiveUpgradeJob.mockReturnValue(null);
  hoisted.tracker.getJob.mockReturnValue({ id: "job-9" });
  hoisted.flaggedRows.mockReturnValue([]);
});

test("re-grab from the origin source denies the exact origin candidate", async () => {
  const result = await replaceLibraryTrackFromSource({
    trackId: 5,
    source: "slskd",
    requireExplicit: false,
  });
  assert.ok(result.ok);
  assert.equal(result.requireExplicit, false);
  assert.equal(result.denied?.source, "slskd");
  assert.deepEqual(hoisted.tracker.addReplacementSearchJob.mock.calls[0]?.[1], {
    requireExplicit: false,
    source: "slskd",
  });
  assert.deepEqual(hoisted.tracker.recordDeniedSource.mock.calls, [
    ["job-9", "slskd", origin.key],
  ]);
  assert.equal(hoisted.tracker.updateMetadata.mock.calls.length, 0);
  assert.equal(hoisted.updateState.mock.calls.length, 0);
});

test("re-grab from another source does not deny the origin", async () => {
  const result = await replaceLibraryTrackFromSource({
    trackId: 5,
    source: "deemix",
    requireExplicit: true,
  });
  assert.ok(result.ok);
  assert.equal(result.denied, null);
  assert.deepEqual(hoisted.tracker.addReplacementSearchJob.mock.calls[0]?.[1], {
    requireExplicit: true,
    source: "deemix",
  });
  assert.equal(hoisted.tracker.recordDeniedSource.mock.calls.length, 0);
});

test("flagged clean tracks are forced explicit-only and their state stays in sync", async () => {
  hoisted.flaggedRows.mockReturnValue([{ trackId: 5, mode: "flag", attempts: 1 }]);
  const result = await replaceLibraryTrackFromSource({
    trackId: 5,
    source: "deemix",
    requireExplicit: false,
  });
  assert.ok(result.ok);
  assert.equal(result.requireExplicit, true);
  assert.deepEqual(hoisted.tracker.addReplacementSearchJob.mock.calls[0]?.[1], {
    requireExplicit: true,
    source: "deemix",
  });
  assert.equal(hoisted.updateState.mock.calls.length, 1);
  const patch = (
    hoisted.updateState.mock.calls[0] as unknown as [unknown, number, Record<string, unknown>]
  )[2];
  assert.equal(patch.status, "searching");
  assert.equal(patch.jobId, "job-9");
  assert.equal(patch.attempts, 2);
  assert.match(String(patch.detail), /deemix/);
  assert.match(String(patch.detail), /explicit/);
});

test("already searching and invalid sources are refused without side effects", async () => {
  hoisted.tracker.addReplacementSearchJob.mockReturnValue(null);
  const busy = await replaceLibraryTrackFromSource({ trackId: 5, source: "deemix" });
  assert.deepEqual(busy, { ok: false, reason: "alreadySearching" });
  assert.equal(hoisted.tracker.recordDeniedSource.mock.calls.length, 0);

  const invalid = await replaceLibraryTrackFromSource({ trackId: 5, source: "  " });
  assert.deepEqual(invalid, { ok: false, reason: "invalidSource" });
});

test("clean replacement still denies the origin and requires explicit", async () => {
  const result = await cleanReplaceLibraryTrack({ trackId: 5 });
  assert.ok(result.ok);
  assert.equal(result.denied?.source, "slskd");
  assert.deepEqual(hoisted.tracker.updateMetadata.mock.calls, [
    ["job-9", { trackName: "Money" }],
  ]);
  assert.deepEqual(hoisted.tracker.addReplacementSearchJob.mock.calls[0]?.[1], {
    requireExplicit: true,
    source: "slskd",
  });
  assert.deepEqual(hoisted.tracker.recordDeniedSource.mock.calls, [
    ["job-9", "slskd", origin.key],
  ]);
});
