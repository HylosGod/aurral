// Replace a clean/censored library copy with an explicit one.
//
// The user marks a track as clean from its three-dot menu. Nothing is deleted
// here: we resolve the exact download job and candidate that supplied the
// current file, block only that candidate for this target (not the whole
// provider), then queue a replacement search restricted to the same provider
// and to explicit copies. The old file is removed by the normal upgrade flow
// only after a verified replacement lands (qualityUpgradeOutcome.ts).

import { resolveAurralOwnedTrackJob } from "./libraryTrackResearchService.ts";
import { currentSource } from "./libraryAlbumResearchService.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "./downloadJobs/compilationCredit.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";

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

export async function cleanReplaceLibraryTrack({
  trackId,
  albumId,
}: {
  trackId?: unknown;
  albumId?: unknown;
} = {}): Promise<CleanReplacementResult> {
  const plan = planCleanReplacement({ trackId, albumId });
  if (!plan.ok) return plan;

  const sourceJob = await withCompilationCredit(plan.job.id);
  if (!sourceJob) return { ok: false, reason: "notOwned" };
  const origin = currentSource(sourceJob);
  const replacementJobId = downloadTracker.addReplacementSearchJob(sourceJob, {
    requireExplicit: true,
    source: origin?.source ?? null,
  });
  if (!replacementJobId) return { ok: false, reason: "alreadySearching" };

  // Block just this candidate inside its provider. A new explicit copy from
  // the same provider (including the same user, another file) stays usable.
  if (origin) downloadTracker.recordDeniedSource(replacementJobId, origin.source, origin.key);
  const replacementJob = downloadTracker.getJob(replacementJobId);
  recordTrackJobQueued(replacementJob);

  if (!downloadTracker.enqueueDownloadPipeline(replacementJobId)) {
    if (replacementJob) {
      await finalizeQualityUpgradeFailure(
        replacementJob,
        "Could not queue a clean replacement search",
      );
    }
    return { ok: false, reason: "queueFailed" };
  }
  return { ok: true, replacementJobId, denied: origin };
}
