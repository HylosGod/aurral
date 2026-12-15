// Replace a clean/censored library copy with an explicit one, and the
// one-time "replace from source" variant of the same machinery.
//
// The user marks a track as clean from its three-dot menu. Nothing is deleted
// here: we resolve the exact download job and candidate that supplied the
// current file, block only that candidate for this target (not the whole
// provider), then queue a replacement search restricted to the same provider
// and to explicit copies. The old file is removed by the normal upgrade flow
// only after a verified replacement lands (qualityUpgradeOutcome.ts).
//
// replaceLibraryTrackFromSource is the manual one-time re-grab: the search is
// restricted to one chosen source instead of the origin source. The origin
// candidate is denied only when the chosen source is the origin. Tracks the
// clean-version scanner has flagged are always treated as explicit-only and
// their replacement state is kept in sync so the background processor can
// reconcile the outcome.

import { db } from "../config/db-sqlite.ts";
import { resolveAurralOwnedTrackJob } from "./libraryTrackResearchService.ts";
import { currentSource } from "./libraryAlbumResearchService.ts";
import { getSourceLabel } from "./downloadSourceService.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "./downloadJobs/compilationCredit.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";
import { stripCleanVersionMarkers } from "./trackMatching/semanticPolicy.ts";
import { logger } from "./logger.ts";

export type CleanReplacementPlan =
  | { ok: true; job: DownloadJob; origin: { source: string; key: string } | null }
  | { ok: false; reason: "notOwned" | "alreadySearching" };

export function planCleanReplacement({
  trackId,
  albumId,
}: {
  trackId?: unknown;
  albumId?: unknown;
} = {}): CleanReplacementPlan {
  const job = resolveAurralOwnedTrackJob({ trackId, albumId });
  if (!job) return { ok: false, reason: "notOwned" };
  if (downloadTracker.findActiveUpgradeJob(job)) return { ok: false, reason: "alreadySearching" };
  return { ok: true, job, origin: currentSource(job) };
}

export type CleanReplacementResult =
  | {
      ok: true;
      replacementJobId: string;
      /** The provider candidate that was blocked, when the file's origin is known. */
      denied: { source: string; key: string } | null;
    }
  | { ok: false; reason: "notOwned" | "alreadySearching" | "queueFailed" };

type StartedReplacement =
  | {
      ok: true;
      replacementJobId: string;
      denied: { source: string; key: string } | null;
    }
  | { ok: false; reason: "notOwned" | "alreadySearching" | "queueFailed" };

async function startReplacementSearch({
  trackId,
  albumId,
  requireExplicit,
  fixedSource,
}: {
  trackId: unknown;
  albumId?: unknown;
  requireExplicit: boolean;
  /** Restrict the search to this source; omit to restrict to the origin source. */
  fixedSource?: string;
}): Promise<StartedReplacement> {
  const plan = planCleanReplacement({ trackId, albumId });
  if (!plan.ok) return plan;

  const sourceJob = await withCompilationCredit(plan.job.id);
  if (!sourceJob) return { ok: false, reason: "notOwned" };
  const origin = currentSource(sourceJob);
  const source = fixedSource ?? origin?.source ?? null;
  const replacementJobId = downloadTracker.addReplacementSearchJob(sourceJob, {
    requireExplicit,
    source,
  });
  if (!replacementJobId) return { ok: false, reason: "alreadySearching" };

  // Tag repair writes the job's title onto the landed file; for an explicit
  // replacement that title must be the base title, not the clean edit's.
  if (requireExplicit) {
    try {
      const stripped = stripCleanVersionMarkers(String(sourceJob.trackName ?? ""));
      if (stripped && stripped !== sourceJob.trackName)
        downloadTracker.updateMetadata(replacementJobId, { trackName: stripped });
    } catch (error) {
      logger.warn("library", "Could not strip clean marker from replacement job title", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Block just this candidate inside its provider when the search is aimed
  // back at the origin source. A new explicit copy from the same provider
  // (including the same user, another file) stays usable.
  const denied = origin && source && origin.source === source ? origin : null;
  if (denied) downloadTracker.recordDeniedSource(replacementJobId, denied.source, denied.key);
  const replacementJob = downloadTracker.getJob(replacementJobId);
  recordTrackJobQueued(replacementJob);

  if (!downloadTracker.enqueueDownloadPipeline(replacementJobId)) {
    if (replacementJob) {
      await finalizeQualityUpgradeFailure(
        replacementJob,
        "Could not queue a replacement search",
      );
    }
    return { ok: false, reason: "queueFailed" };
  }
  return { ok: true, replacementJobId, denied };
}

export async function cleanReplaceLibraryTrack({
  trackId,
  albumId,
}: {
  trackId?: unknown;
  albumId?: unknown;
} = {}): Promise<CleanReplacementResult> {
  return startReplacementSearch({ trackId, albumId, requireExplicit: true });
}

// --- One-time re-grab from a chosen source -----------------------------------

export type SourceReplacementResult =
  | {
      ok: true;
      replacementJobId: string;
      source: string;
      requireExplicit: boolean;
      denied: { source: string; key: string } | null;
    }
  | {
      ok: false;
      reason: "notOwned" | "alreadySearching" | "queueFailed" | "invalidSource";
    };

function numericTrackId(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

type FlaggedRow = { mode: string; attempts: number };

async function flaggedCleanRow(trackId: number): Promise<FlaggedRow | null> {
  try {
    const { getForkDb } = await import("../fork/db/forkDb.ts");
    const { flaggedReplacementRows } = await import("../fork/policies/cleanVersionStore.ts");
    const row = flaggedReplacementRows(getForkDb()).find((entry) => entry.trackId === trackId);
    return row ? { mode: row.mode, attempts: row.attempts } : null;
  } catch {
    return null;
  }
}

function mediaBaselineJson(trackId: number): string | null {
  try {
    const media = db
      .prepare<[number], { path: string; size: number | null; mtime_ms: number | null }>(
        "SELECT path, size, mtime_ms FROM library_media_files WHERE track_id = ? AND available = 1 ORDER BY id LIMIT 1",
      )
      .get(trackId);
    if (!media) return null;
    return JSON.stringify({
      path: media.path,
      size: media.size,
      mtimeMs: media.mtime_ms,
      at: Date.now(),
    });
  } catch {
    return null;
  }
}

async function syncFlaggedRow(
  trackId: number,
  flagged: FlaggedRow,
  patch: { jobId: string; baseline: string | null; detail: string },
) {
  try {
    const { getForkDb } = await import("../fork/db/forkDb.ts");
    const { updateReplacementState } = await import("../fork/policies/cleanVersionStore.ts");
    updateReplacementState(getForkDb(), trackId, {
      status: "searching",
      jobId: patch.jobId,
      baseline: patch.baseline,
      attempts: flagged.attempts + 1,
      detail: patch.detail,
    });
  } catch {
    // Fork DB unavailable (e.g. upstream-only runs): the search still proceeds.
  }
}

/**
 * One-time re-grab: search only `source` for a new copy of this track. The
 * file is swapped only after a verified download lands. Flagged clean tracks
 * are always explicit-only here, whatever the caller asked for.
 */
export async function replaceLibraryTrackFromSource({
  trackId,
  albumId,
  source,
  requireExplicit = false,
}: {
  trackId: unknown;
  albumId?: unknown;
  source: unknown;
  requireExplicit?: boolean;
}): Promise<SourceReplacementResult> {
  const chosen = String(source ?? "").trim();
  if (!chosen || chosen.length > 64 || /\s/.test(chosen))
    return { ok: false, reason: "invalidSource" };

  const numericId = numericTrackId(trackId);
  const flagged = numericId != null ? await flaggedCleanRow(numericId) : null;
  const effectiveExplicit =
    requireExplicit === true || (flagged != null && flagged.mode === "flag");

  const started = await startReplacementSearch({
    trackId,
    albumId,
    requireExplicit: effectiveExplicit,
    fixedSource: chosen,
  });
  if (!started.ok) return started;

  if (flagged && numericId != null) {
    await syncFlaggedRow(numericId, flagged, {
      jobId: started.replacementJobId,
      baseline: mediaBaselineJson(numericId),
      detail: `Searching ${getSourceLabel(chosen)} for ${
        effectiveExplicit ? "an explicit copy" : "a replacement"
      } (manual re-grab)…`,
    });
  }
  return {
    ok: true,
    replacementJobId: started.replacementJobId,
    source: chosen,
    requireExplicit: effectiveExplicit,
    denied: started.denied,
  };
}
