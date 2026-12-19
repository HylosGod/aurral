// Flagged clean versions start replacing themselves, in the background.
//
// When a track is flagged (mode 'flag' in fork_clean_quarantine) the user has
// already decided the clean copy is unwanted. This processor runs on a timer
// (and right after a flagging apply) and, per flagged track:
//   1. If a verified explicit/original twin is already in the library, the
//      clean copy is held back (out of playlists, unmonitored, files moved
//      into the quarantine folder) — the replacement has already landed.
//   2. Otherwise an explicit-only download search is started through the
//      normal clean-replacement service. The old file is only swapped after
//      a verified explicit download lands (qualityUpgradeOutcome).
// Search progress is reconciled back onto the quarantine row, failures are
// retried a bounded number of times, and everything is recorded as change
// items under the original flagging run so revert still works.

import path from "node:path";
import type Database from "better-sqlite3";
import { logger } from "../../services/logger.ts";
import { readForkSetting, writeForkSetting } from "../db/forkSettings.ts";
import {
  flaggedReplacementRows,
  holdBackAndQuarantine,
  restoreTrackFiles,
  updateReplacementState,
  type FlaggedReplacementRow,
  type TrackFileMove,
} from "./cleanVersionStore.ts";
import { hasCleanMarker, normalizeArtist, normalizeVersionTitle } from "./cleanVersion.ts";

export const MAX_REPLACEMENT_ATTEMPTS = 3;
const FAILED_RETRY_DELAY_SEC = 30 * 60;
const SEARCH_SETTLE_MS = 120_000;

export type ReplacementStart =
  | { state: "searching"; jobId: string | null; detail?: string }
  | { state: "blocked"; detail: string }
  | { state: "failed"; detail: string };

export type ReplacementCheck = { state: "pending" | "done" | "failed"; detail?: string };

export type MediaBaseline = {
  path: string | null;
  size: number | null;
  mtimeMs: number | null;
  at: number;
};

export type ReplacementOutcome = { trackId: number; action: string; detail: string };

export type CleanReplacementDeps = {
  forkDb: Database.Database;
  aurralDb: Database.Database;
  libraryRoot: string | null;
  /** Only process these tracks (manual runs). Also forces retry of failed/blocked rows. */
  trackIds?: readonly number[];
  dryRun?: boolean;
  startReplacement?: (trackId: number) => Promise<ReplacementStart>;
  checkReplacement?: (args: {
    trackId: number;
    jobId: string | null;
    baseline: MediaBaseline | null;
    aurralDb: Database.Database;
  }) => Promise<ReplacementCheck>;
};

type TrackFacts = {
  id: number;
  title: string;
  artist: string | null;
  monitored: number;
  durationMs: number | null;
  path: string | null;
  size: number | null;
  mtimeMs: number | null;
};

function trackFacts(aurralDb: Database.Database, trackId: number): TrackFacts | null {
  const track = aurralDb
    .prepare<[number], { id: number; title: string; artist_name: string | null; monitored: number }>(
      "SELECT id, title, artist_name, monitored FROM library_tracks WHERE id = ?",
    )
    .get(trackId);
  if (!track) return null;
  const media = aurralDb
    .prepare<[number], { path: string; duration_ms: number | null; size: number | null; mtime_ms: number | null }>(
      "SELECT path, duration_ms, size, mtime_ms FROM library_media_files WHERE track_id = ? AND available = 1 ORDER BY id LIMIT 1",
    )
    .get(trackId);
  return {
    id: track.id,
    title: track.title,
    artist: track.artist_name,
    monitored: track.monitored,
    durationMs: media?.duration_ms ?? null,
    path: media?.path ?? null,
    size: media?.size ?? null,
    mtimeMs: media?.mtime_ms ?? null,
  };
}

function mediaBaseline(aurralDb: Database.Database, trackId: number): MediaBaseline {
  const facts = trackFacts(aurralDb, trackId);
  return {
    path: facts?.path ?? null,
    size: facts?.size ?? null,
    mtimeMs: facts?.mtimeMs ?? null,
    at: Date.now(),
  };
}

function parseBaseline(raw: string | null): MediaBaseline | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as MediaBaseline;
  } catch {
    return null;
  }
  return null;
}

type TwinFacts = TrackFacts & { deltaMs: number };

/** Best verified explicit/original twin for a flagged clean track, if any. */
function findExplicitTwin(
  aurralDb: Database.Database,
  forkDb: Database.Database,
  clean: TrackFacts,
  toleranceMs: number,
  storedPartnerId: number | null,
): TwinFacts | null {
  const cleanTitle = normalizeVersionTitle(clean.title);
  if (!cleanTitle || clean.durationMs == null) return null;
  const quarantined = new Set(
    forkDb
      .prepare<[], { track_id: number }>("SELECT track_id FROM fork_clean_quarantine")
      .all()
      .map((row) => row.track_id),
  );
  const rows = aurralDb
    .prepare<
      [],
      {
        id: number;
        title: string;
        artist_name: string | null;
        monitored: number;
        duration_ms: number | null;
      }
    >(
      `SELECT t.id, t.title, t.artist_name, t.monitored, m.duration_ms
       FROM library_tracks t
       JOIN library_media_files m ON m.track_id = t.id AND m.available = 1
       WHERE t.id != ?`,
    )
    .all(clean.id);
  // Same raw title is fine: provider-flag evidence flags one copy clean
  // while its twin carries the identical plain title. What matters is the
  // candidate itself carries no clean marker and is not quarantined.
  const byId = new Map<number, TwinFacts>();
  for (const row of rows) {
    if (quarantined.has(row.id)) continue;
    if (hasCleanMarker(row.title)) continue;
    if (normalizeVersionTitle(row.title) !== cleanTitle) continue;
    if (row.duration_ms == null) continue;
    const deltaMs = Math.abs(row.duration_ms - clean.durationMs);
    if (deltaMs > toleranceMs) continue;
    const existing = byId.get(row.id);
    if (existing && existing.deltaMs <= deltaMs) continue;
    byId.set(row.id, {
      id: row.id,
      title: row.title,
      artist: row.artist_name,
      monitored: row.monitored,
      durationMs: row.duration_ms,
      path: null,
      size: null,
      mtimeMs: null,
      deltaMs,
    });
  }
  const pool = [...byId.values()];
  if (pool.length === 0) return null;
  const cleanArtist = normalizeArtist(clean.artist);
  const sameArtist = pool.filter(
    (entry) => cleanArtist !== "" && normalizeArtist(entry.artist) === cleanArtist,
  );
  let candidates = sameArtist.length > 0 ? sameArtist : pool;
  // With no artist match, only trust the pairing when it is unambiguous.
  if (sameArtist.length === 0 && candidates.length > 1) return null;
  const stored = storedPartnerId == null ? undefined : candidates.find((c) => c.id === storedPartnerId);
  if (stored) return stored;
  candidates = [...candidates].sort(
    (a, b) => b.monitored - a.monitored || a.deltaMs - b.deltaMs || a.id - b.id,
  );
  return candidates[0] ?? null;
}

function storedPartnerId(reasons: readonly string[]): number | null {
  for (const reason of reasons) {
    const match = /pairs with explicit\/original copy #(\d+)/.exec(reason);
    if (match) return Number(match[1]);
  }
  return null;
}

const defaultStartReplacement = async (trackId: number): Promise<ReplacementStart> => {
  // Dynamic imports: the download stack opens the app DB at load time, which
  // fork unit tests (fixture DBs) must not trigger.
  const { cleanReplaceLibraryTrack } = await import(
    "../../services/libraryCleanReplacementService.ts"
  );
  const result = await cleanReplaceLibraryTrack({ trackId: String(trackId) });
  if (result.ok) return { state: "searching", jobId: result.replacementJobId };
  if (result.reason === "alreadySearching") {
    const { downloadTracker } = await import("../../services/downloadJobs/downloadTracker.ts");
    const { resolveAurralOwnedTrackJob } = await import(
      "../../services/libraryTrackResearchService.ts"
    );
    const source = resolveAurralOwnedTrackJob({ trackId: String(trackId) });
    const active = source ? downloadTracker.findActiveUpgradeJob(source) : null;
    return {
      state: "searching",
      jobId: active?.id ?? null,
      detail: "An explicit replacement search is already running for this track.",
    };
  }
  if (result.reason === "notOwned")
    return {
      state: "blocked",
      detail:
        "This file is not Aurral-managed, so an automated explicit replacement cannot be started for it.",
    };
  return { state: "failed", detail: "Could not queue the explicit replacement search." };
};

async function defaultCheckReplacement(args: {
  trackId: number;
  jobId: string | null;
  baseline: MediaBaseline | null;
  aurralDb: Database.Database;
}): Promise<ReplacementCheck> {
  const { trackId, jobId, baseline, aurralDb } = args;
  const { downloadTracker } = await import("../../services/downloadJobs/downloadTracker.ts");
  let job = jobId ? downloadTracker.getJob(jobId) : null;
  if (!job) {
    const { resolveAurralOwnedTrackJob } = await import(
      "../../services/libraryTrackResearchService.ts"
    );
    const source = resolveAurralOwnedTrackJob({ trackId: String(trackId) });
    job = source ? downloadTracker.findActiveUpgradeJob(source) : null;
  }
  if (job) {
    if (job.status === "done") return { state: "done" };
    if (job.status === "failed" || job.status === "cancelled") return { state: "failed" };
    if (job.status === "blocked")
      return {
        state: "pending",
        detail: "Replacement downloaded but is held for review in Downloads.",
      };
    return { state: "pending" };
  }
  // Replacement jobs are deleted on both success and failure. Tell them
  // apart by whether the library file actually changed since the search began.
  const now = mediaBaseline(aurralDb, trackId);
  const fileChanged =
    baseline != null &&
    ((baseline.path != null && now.path !== baseline.path) ||
      (baseline.size != null && now.size !== baseline.size) ||
      (baseline.mtimeMs != null && now.mtimeMs !== baseline.mtimeMs));
  if (fileChanged) return { state: "done" };
  if (baseline != null && Date.now() - baseline.at > SEARCH_SETTLE_MS) return { state: "failed" };
  return { state: "pending" };
}

function resolveQuarantineFolder(
  forkDb: Database.Database,
  libraryRoot: string | null,
  dryRun: boolean,
): { folder: string; source: "configured" | "default" } | null {
  const settings = readForkSetting(forkDb, "cleanVersion");
  if (settings.fileQuarantine.enabled && settings.fileQuarantine.folder)
    return { folder: settings.fileQuarantine.folder, source: "configured" };
  if (!libraryRoot) return null;
  const folder = path.join(path.resolve(libraryRoot), "quarantine-clean");
  if (!dryRun) {
    writeForkSetting(forkDb, "cleanVersion", {
      ...settings,
      fileQuarantine: { enabled: true, folder },
    });
  }
  return { folder, source: "default" };
}

async function reconcileSearch(
  row: FlaggedReplacementRow,
  deps: CleanReplacementDeps,
): Promise<ReplacementOutcome> {
  const check = deps.checkReplacement ?? defaultCheckReplacement;
  const result = await check({
    trackId: row.trackId,
    jobId: row.replacementJobId,
    baseline: parseBaseline(row.replacementBaseline),
    aurralDb: deps.aurralDb,
  });
  if (result.state === "done") {
    const detail = `Explicit copy downloaded${row.replacementJobId ? ` (job ${row.replacementJobId})` : ""}; the clean copy was replaced.`;
    if (!deps.dryRun)
      updateReplacementState(deps.forkDb, row.trackId, { status: "replaced_download", detail });
    return { trackId: row.trackId, action: "replaced_download", detail };
  }
  if (result.state === "failed") {
    const detail = "No explicit copy was found, or the download failed. See Downloads history.";
    if (!deps.dryRun)
      updateReplacementState(deps.forkDb, row.trackId, { status: "failed", detail });
    return { trackId: row.trackId, action: "failed", detail };
  }
  if (result.detail && result.detail !== row.replacementDetail && !deps.dryRun)
    updateReplacementState(deps.forkDb, row.trackId, { detail: result.detail });
  return {
    trackId: row.trackId,
    action: "searching",
    detail: result.detail ?? row.replacementDetail ?? "Searching for an explicit copy…",
  };
}

async function processPendingRow(
  row: FlaggedReplacementRow,
  deps: CleanReplacementDeps,
  toleranceMs: number,
): Promise<ReplacementOutcome> {
  if (row.replacementStatus === "searching") return reconcileSearch(row, deps);

  const clean = trackFacts(deps.aurralDb, row.trackId);
  if (!clean) {
    const detail = "Flagged track is no longer in the library.";
    if (!deps.dryRun)
      updateReplacementState(deps.forkDb, row.trackId, { status: "blocked", detail });
    return { trackId: row.trackId, action: "blocked", detail };
  }

  const twin = findExplicitTwin(
    deps.aurralDb,
    deps.forkDb,
    clean,
    toleranceMs,
    storedPartnerId(row.reasons),
  );
  if (twin) {
    const resolved = resolveQuarantineFolder(deps.forkDb, deps.libraryRoot, deps.dryRun === true);
    if (!resolved) {
      const detail = `Explicit copy #${twin.id} is already in the library, but the library folder is unknown, so the clean copy was not held back.`;
      if (!deps.dryRun)
        updateReplacementState(deps.forkDb, row.trackId, { status: "blocked", detail });
      return { trackId: row.trackId, action: "blocked", detail };
    }
    const detail = `Explicit copy #${twin.id} was already in the library; clean copy held back.`;
    if (deps.dryRun)
      return { trackId: row.trackId, action: "would_replace_twin", detail };
    let moves: TrackFileMove[] = [];
    try {
      moves = holdBackAndQuarantine(
        deps.forkDb,
        deps.aurralDb,
        row.runId,
        [row.trackId],
        resolved.folder,
        deps.libraryRoot,
      ).moves;
    } catch (error) {
      restoreTrackFiles(deps.aurralDb, resolved.folder, moves);
      const detail = `Could not hold back the clean copy: ${error instanceof Error ? error.message : String(error)}`;
      updateReplacementState(deps.forkDb, row.trackId, { status: "blocked", detail });
      return { trackId: row.trackId, action: "blocked", detail };
    }
    updateReplacementState(deps.forkDb, row.trackId, {
      status: "replaced_twin",
      mode: "hidden",
      twinTrackId: twin.id,
      detail:
        detail +
        (moves.length > 0
          ? ` ${moves.length} file(s) moved to quarantine${resolved.source === "default" ? " (quarantine folder enabled in settings)" : ""}.`
          : " No file move was needed."),
    });
    return { trackId: row.trackId, action: "replaced_twin", detail };
  }

  if (deps.dryRun)
    return {
      trackId: row.trackId,
      action: "would_search",
      detail: "No verified explicit twin in the library; an explicit-only download search would start.",
    };

  const start = deps.startReplacement ?? defaultStartReplacement;
  let started: ReplacementStart;
  try {
    started = await start(row.trackId);
  } catch (error) {
    started = {
      state: "failed",
      detail: `Could not start the explicit replacement search: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (started.state === "searching") {
    updateReplacementState(deps.forkDb, row.trackId, {
      status: "searching",
      jobId: started.jobId,
      baseline: JSON.stringify(mediaBaseline(deps.aurralDb, row.trackId)),
      attempts: row.attempts + 1,
      detail: started.detail ?? "Searching enabled sources for an explicit copy…",
    });
    return {
      trackId: row.trackId,
      action: "searching",
      detail: started.detail ?? "Searching enabled sources for an explicit copy…",
    };
  }
  updateReplacementState(deps.forkDb, row.trackId, {
    status: started.state,
    detail: started.detail,
    attempts: row.attempts + 1,
  });
  return { trackId: row.trackId, action: started.state, detail: started.detail };
}

let passRunning = false;

/**
 * One replacement pass over flagged tracks: reconcile running searches, hold
 * back tracks whose explicit twin already exists, and start explicit-only
 * searches for the rest. Safe to call from the scheduler and from routes;
 * overlapping passes are coalesced.
 */
export async function processPendingCleanReplacements(
  deps: CleanReplacementDeps,
): Promise<{ alreadyRunning: boolean; dryRun: boolean; outcomes: ReplacementOutcome[] }> {
  if (passRunning) return { alreadyRunning: true, dryRun: deps.dryRun === true, outcomes: [] };
  passRunning = true;
  try {
    const settings = readForkSetting(deps.forkDb, "cleanVersion");
    const toleranceMs = Math.max(0, settings.durationToleranceSec) * 1000;
    const forced = new Set(deps.trackIds ?? []);
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = flaggedReplacementRows(deps.forkDb).filter((row) => {
      if (row.mode !== "flag") return false;
      if (deps.trackIds && !forced.has(row.trackId)) return false;
      switch (row.replacementStatus) {
        case "searching":
        case "pending":
          return true;
        case "failed":
          return (
            forced.has(row.trackId) ||
            (row.attempts < MAX_REPLACEMENT_ATTEMPTS &&
              (row.updatedAt === 0 || nowSec - row.updatedAt >= FAILED_RETRY_DELAY_SEC))
          );
        case "blocked":
          return forced.has(row.trackId);
        case "replaced_download":
          // Forced runs may re-check a completed replacement (e.g. the swap
          // landed another copy of the clean audio from an unmarked listing).
          return forced.has(row.trackId);
        default:
          return false;
      }
    });
    const outcomes: ReplacementOutcome[] = [];
    for (const row of rows) {
      try {
        outcomes.push(await processPendingRow(row, deps, toleranceMs));
      } catch (error) {
        logger.warn("fork", "clean-version replacement failed for a track", {
          trackId: row.trackId,
          message: error instanceof Error ? error.message : String(error),
        });
        outcomes.push({
          trackId: row.trackId,
          action: "failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!deps.dryRun && outcomes.length > 0)
      logger.info("fork", "clean-version replacement pass", {
        processed: outcomes.length,
        actions: outcomes.map((o) => o.action).join(","),
      });
    return { alreadyRunning: false, dryRun: deps.dryRun === true, outcomes };
  } finally {
    passRunning = false;
  }
}
