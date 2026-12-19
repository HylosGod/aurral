// Temp-folder space gate: max-size and free-space checks, always on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import {
  evaluateSpaceGate,
  formatBytes,
  freeFloorBytes,
  GiB,
  resetSpaceGateCache,
  spaceGateHoldsMove,
  type SpaceGateDeps,
} from "../../backend/fork/spaceGate/gate.ts";
import { folderSizeBytes } from "../../backend/fork/spaceGate/measure.ts";
import {
  DEFAULT_SPACE_GATE_SETTINGS,
  parseSpaceGateSettings,
} from "../../backend/fork/spaceGate/settings.ts";
import { readForkSetting, writeForkSetting } from "../../backend/fork/db/forkSettings.ts";
import { fixtureForkDb } from "./libraryFixture.ts";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fork-space-gate-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

function deps(options: {
  settings?: unknown;
  usedGb?: number;
  freeGb?: number | null;
  totalGb?: number;
}): SpaceGateDeps {
  return {
    settings: () => parseSpaceGateSettings(options.settings ?? {}),
    defaultTempFolder: () => "/data/_staging",
    folderSize: () => (options.usedGb ?? 0) * GiB,
    volume: () =>
      options.freeGb === null
        ? null
        : { freeBytes: (options.freeGb ?? 500) * GiB, totalBytes: (options.totalGb ?? 1000) * GiB },
    now: () => 1,
  };
}

test("defaults: 50 GB max, floor max(5 GB, 5%)", () => {
  assert.deepEqual(parseSpaceGateSettings(null), {
    tempFolder: "",
    maxSizeGb: 50,
    freeFloorGb: 5,
    freeFloorPercent: 5,
  });
  assert.equal(freeFloorBytes(DEFAULT_SPACE_GATE_SETTINGS, 1000 * GiB), 50 * GiB);
  assert.equal(freeFloorBytes(DEFAULT_SPACE_GATE_SETTINGS, 20 * GiB), 5 * GiB);
});

test("max-size check blocks at or above the limit and allows below it", () => {
  const over = evaluateSpaceGate(deps({ usedGb: 50 }));
  assert.equal(over.blocked, true);
  assert.deepEqual(over.reasons, ["maxSize"]);
  const under = evaluateSpaceGate(deps({ usedGb: 49.9 }));
  assert.equal(under.blocked, false);
  const custom = evaluateSpaceGate(deps({ settings: { maxSizeGb: 10 }, usedGb: 11 }));
  assert.equal(custom.blocked, true);
});

test("free-space check blocks below the floor and allows above it", () => {
  // 1000 GB volume -> 5% = 50 GB floor.
  const low = evaluateSpaceGate(deps({ freeGb: 40 }));
  assert.equal(low.blocked, true);
  assert.deepEqual(low.reasons, ["freeSpace"]);
  const ok = evaluateSpaceGate(deps({ freeGb: 60 }));
  assert.equal(ok.blocked, false);
  // Small volume: fixed 5 GB part wins over 5%.
  assert.equal(evaluateSpaceGate(deps({ freeGb: 4, totalGb: 20 })).blocked, true);
  assert.equal(evaluateSpaceGate(deps({ freeGb: 6, totalGb: 20 })).blocked, false);
  // Unreadable volume holds downloads rather than guessing.
  assert.deepEqual(evaluateSpaceGate(deps({ freeGb: null })).reasons, ["unreadable"]);
});

test("cannot be disabled through settings payloads, 0, negative or huge values", () => {
  const attempts = [
    { enabled: false },
    { disabled: true },
    { maxSizeGb: 0 },
    { maxSizeGb: -5 },
    { maxSizeGb: Number.POSITIVE_INFINITY },
    { maxSizeGb: "off" },
    { freeFloorGb: 0, freeFloorPercent: 0 },
    { freeFloorGb: -1, freeFloorPercent: -10 },
  ];
  for (const settings of attempts) {
    const parsed = parseSpaceGateSettings(settings);
    assert.ok(parsed.maxSizeGb >= 1 && parsed.maxSizeGb <= 100_000, JSON.stringify(settings));
    assert.ok(parsed.freeFloorGb >= 1, JSON.stringify(settings));
    assert.ok(parsed.freeFloorPercent >= 1, JSON.stringify(settings));
    assert.equal("enabled" in parsed, false);
    // Full folder still blocks whatever the payload said.
    assert.equal(evaluateSpaceGate(deps({ settings, usedGb: 200_000 })).blocked, true);
    assert.equal(evaluateSpaceGate(deps({ settings, freeGb: 0.5, totalGb: 20 })).blocked, true);
  }
  const fork = fixtureForkDb();
  writeForkSetting(fork, "spaceGate", { enabled: false, maxSizeGb: 0, freeFloorGb: -3 });
  const stored = readForkSetting(fork, "spaceGate");
  assert.deepEqual(stored, { tempFolder: "", maxSizeGb: 1, freeFloorGb: 1, freeFloorPercent: 5 });
});

test("env vars do not switch the gate off", () => {
  const saved = { ...process.env };
  process.env.AURRAL_SPACE_GATE = "off";
  process.env.SPACE_GATE_ENABLED = "false";
  process.env.AURRAL_DISABLE_SPACE_GATE = "1";
  try {
    resetSpaceGateCache();
    assert.equal(evaluateSpaceGate(deps({ usedGb: 80 })).blocked, true);
  } finally {
    process.env = saved;
  }
});

test("message names the folder, used size, limit, free space and floor", () => {
  const status = evaluateSpaceGate(
    deps({ settings: { tempFolder: "/srv/tmp-downloads" }, usedGb: 60, freeGb: 3 }),
  );
  assert.match(status.message, /temp download folder \/srv\/tmp-downloads/);
  assert.match(status.message, /uses 60\.0 GB of its 50\.0 GB limit/);
  assert.match(status.message, /3\.0 GB free on its drive \(floor 50\.0 GB\)/);
  assert.match(status.message, /^Space gate is holding new downloads/);
  assert.equal(formatBytes(512 * 1024 ** 2), "512 MB");
});

test("folder size counts files recursively; moves are held only when they don't free the temp folder", () => {
  const staging = path.join(temp, "_staging", "slskd", "job1");
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, "a.flac"), Buffer.alloc(1000));
  fs.writeFileSync(path.join(temp, "_staging", "b.flac"), Buffer.alloc(500));
  assert.equal(folderSizeBytes(path.join(temp, "_staging")), 1500);
  const blocked = deps({ settings: { tempFolder: path.join(temp, "_staging") }, usedGb: 99 });
  // Source inside temp, destination on the same volume: holding the move would keep temp full? No:
  // a same-volume move doesn't free space, so hold it.
  assert.equal(spaceGateHoldsMove(path.join(staging, "a.flac"), temp, blocked), true);
  // Source outside the temp folder: the move doesn't help the temp folder -> hold.
  assert.equal(spaceGateHoldsMove("/elsewhere/x.flac", temp, blocked), true);
  const open = deps({ settings: { tempFolder: path.join(temp, "_staging") }, usedGb: 1 });
  assert.equal(spaceGateHoldsMove("/elsewhere/x.flac", temp, open), false);
});
