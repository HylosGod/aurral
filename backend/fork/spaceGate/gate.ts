// Hard-coded temp-folder space gate (the user, Dec 9, 2026). Always on: not a
// plugin, not a toggle. Two checks on the temp download folder:
//  - max size: the folder's contents against the configured maximum;
//  - free space: statfs free space on the volume holding the folder, against
//    a floor of max(freeFloorGb, freeFloorPercent % of the volume).
// When either trips, new downloads are held (before a queued job starts and
// before a source starts fetching), and finished downloads are held before the
// move into the Library when that move would not free space in the temp folder
// (same volume). A move from the temp folder to another drive is let through,
// because it is what frees the temp folder again.

import path from "node:path";
import { logger } from "../../services/logger.ts";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { getForkDb, peekForkDb } from "../db/forkDb.ts";
import { readForkSetting } from "../db/forkSettings.ts";
import { folderSizeBytes, volumeId, volumeSpace, type VolumeSpace } from "./measure.ts";
import { SPACE_GATE_BOUNDS, type SpaceGateSettings } from "./settings.ts";

export const GiB = 1024 ** 3;
export const HOLD_DELAY_SECONDS = 30;
const CACHE_MS = 5000;

export type SpaceGateReason = "maxSize" | "freeSpace" | "unreadable";

export type SpaceGateStatus = {
  blocked: boolean;
  reasons: SpaceGateReason[];
  tempFolder: string;
  usedBytes: number;
  maxSizeBytes: number;
  freeBytes: number | null;
  totalBytes: number | null;
  freeFloorBytes: number | null;
  settings: SpaceGateSettings;
  bounds: typeof SPACE_GATE_BOUNDS;
  message: string;
  checkedAt: number;
};

export type SpaceGateDeps = {
  settings: () => SpaceGateSettings;
  defaultTempFolder: () => string;
  folderSize: (folder: string) => number;
  volume: (folder: string) => VolumeSpace | null;
  now: () => number;
};

const productionDeps: SpaceGateDeps = {
  settings: () => readForkSetting(peekForkDb() ?? getForkDb(), "spaceGate"),
  defaultTempFolder: () => path.join(resolveAurralDataDir(), "_staging"),
  folderSize: folderSizeBytes,
  volume: volumeSpace,
  now: () => Date.now(),
};

export function formatBytes(bytes: number) {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

export function freeFloorBytes(settings: SpaceGateSettings, totalBytes: number | null) {
  const fixed = settings.freeFloorGb * GiB;
  const share = totalBytes ? (settings.freeFloorPercent / 100) * totalBytes : 0;
  return Math.max(fixed, share);
}

function describe(status: Omit<SpaceGateStatus, "message">) {
  const folder = `temp download folder ${status.tempFolder}`;
  const used = `uses ${formatBytes(status.usedBytes)} of its ${formatBytes(status.maxSizeBytes)} limit`;
  const free =
    status.freeBytes === null || status.freeFloorBytes === null
      ? "free space on its drive could not be read"
      : `${formatBytes(status.freeBytes)} free on its drive (floor ${formatBytes(status.freeFloorBytes)})`;
  if (!status.blocked) return `Space gate OK: ${folder} ${used}; ${free}.`;
  return `Space gate is holding new downloads: ${folder} ${used}; ${free}. Downloads already running finish; finished files wait before moving into the Library unless the move frees space in the temp folder.`;
}

export function evaluateSpaceGate(deps: SpaceGateDeps = productionDeps): SpaceGateStatus {
  const settings = deps.settings();
  const tempFolder = settings.tempFolder || deps.defaultTempFolder();
  const volume = deps.volume(tempFolder);
  const usedBytes = deps.folderSize(tempFolder);
  const maxSizeBytes = settings.maxSizeGb * GiB;
  const floor = volume ? freeFloorBytes(settings, volume.totalBytes) : null;
  const reasons: SpaceGateReason[] = [];
  if (usedBytes >= maxSizeBytes) reasons.push("maxSize");
  if (!volume) reasons.push("unreadable");
  else if (floor !== null && volume.freeBytes < floor) reasons.push("freeSpace");
  const base = {
    blocked: reasons.length > 0,
    reasons,
    tempFolder,
    usedBytes,
    maxSizeBytes,
    freeBytes: volume?.freeBytes ?? null,
    totalBytes: volume?.totalBytes ?? null,
    freeFloorBytes: floor,
    settings,
    bounds: SPACE_GATE_BOUNDS,
    checkedAt: deps.now(),
  };
  return { ...base, message: describe(base) };
}

let cached: { status: SpaceGateStatus; deps: SpaceGateDeps } | null = null;
let lastBlocked: boolean | null = null;

function logTransition(status: SpaceGateStatus) {
  if (lastBlocked === status.blocked) return;
  const first = lastBlocked === null;
  lastBlocked = status.blocked;
  if (status.blocked) logger.warn("downloads", status.message, { reasons: status.reasons });
  else if (!first) logger.info("downloads", `Space gate released. ${status.message}`);
}

export function spaceGateStatus({ fresh = false } = {}, deps: SpaceGateDeps = productionDeps) {
  const cachedDeps = cached?.deps === deps;
  if (!fresh && cached && cachedDeps && deps.now() - cached.status.checkedAt < CACHE_MS)
    return cached.status;
  const status = evaluateSpaceGate(deps);
  cached = { status, deps };
  logTransition(status);
  return status;
}

export function resetSpaceGateCache() {
  cached = null;
  lastBlocked = null;
}

/** Wiring point helper: true when new downloads must wait. */
export function spaceGateHoldsNewDownloads() {
  try {
    return spaceGateStatus().blocked;
  } catch (error) {
    logger.warn("downloads", "Space gate check failed; holding new downloads.", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

const within = (root: string, target: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/**
 * Wiring point helper: true when a finished download must wait before it is
 * moved into the Library. Held when the gate is tripped and the move would not
 * free the temp folder: the source is outside the temp folder, or the Library
 * is on the same volume as the temp folder.
 */
export function spaceGateHoldsMove(
  sourcePath: string,
  destinationDir: string,
  deps: SpaceGateDeps = productionDeps,
) {
  let status: SpaceGateStatus;
  try {
    status = spaceGateStatus({}, deps);
  } catch {
    return true;
  }
  if (!status.blocked) return false;
  if (!within(status.tempFolder, sourcePath)) return true;
  const sourceDevice = volumeId(sourcePath);
  const destinationDevice = volumeId(destinationDir);
  // Unknown devices count as "same volume": hold rather than risk filling the drive.
  return sourceDevice === null || destinationDevice === null || sourceDevice === destinationDevice;
}
