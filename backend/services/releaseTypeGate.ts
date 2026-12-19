// Release-type policy at the grab layer.
//
// Monitoring reconcile already filters releases by the user's rules
// (monitoringDefaults: Album/EP/Single + allowed extras) when *selecting*
// what to acquire. But every other path that forms a download — playlist
// and flow jobs, missing-track searches, quality upgrades — could still
// pull compilations, live releases or DJ mixes because nothing re-checked
// the rules once a job existed. This gate closes that hole at dispatch:
// automated jobs whose requested release group falls outside the effective
// rules are failed with a clear reason instead of being downloaded.
//
// User-initiated work is never gated: manual album/track adds (cause
// "request"), manual selections, album research, and clean/source
// replacements (manualReplacementSearch) all pass through untouched.

import { db } from "../config/db-sqlite.ts";
import { downloadCause, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { getMonitoringDefaults, readArtistMonitoring } from "./monitoringStore.ts";
import type { MonitorRules } from "./monitoring.ts";
import type { ReleaseManifest } from "./releaseManifest.ts";

const AUTOMATED_CAUSES = new Set(["monitoring", "missing", "playlist", "flow", "upgrade"]);

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

export function isAutomatedGrabJob(args: {
  causeKind: string | null | undefined;
  manualReplacementSearch?: boolean;
  manualSelection?: boolean;
  albumResearch?: boolean;
}): boolean {
  if (args.manualSelection === true || args.albumResearch === true) return false;
  if (args.manualReplacementSearch === true) return false;
  return args.causeKind != null && AUTOMATED_CAUSES.has(args.causeKind);
}

export type ReleaseClassification = {
  type: string | null;
  secondaryTypes: string[];
};

/**
 * Why this release is outside the rules, or null when it is allowed.
 * Only known facts block: an unknown primary type never blocks on type
 * alone, but a known disallowed secondary type (compilation, live,
 * DJ-mix…) always does.
 */
export function releaseTypeBlockReason(
  classification: ReleaseClassification,
  rules: MonitorRules,
): string | null {
  const secondaryHit = classification.secondaryTypes.find(
    (type) => !rules.extraTypes.includes(lower(type)),
  );
  if (secondaryHit)
    return `Skipped by your release-type rules: ${secondaryHit} releases are not downloaded automatically`;
  if (classification.type && !rules.types.includes(lower(classification.type)))
    return `Skipped by your release-type rules: ${classification.type} releases are not downloaded automatically (only ${rules.types.join(", ")} are)`;
  return null;
}

const libraryAlbumMetaStmt = db.prepare<[string], { metadata_json: string | null }>(
  "SELECT metadata_json FROM library_albums WHERE lower(mbid) = lower(?) ORDER BY id DESC LIMIT 1",
);

function parseClassification(json: string | null | undefined): ReleaseClassification {
  if (!json) return { type: null, secondaryTypes: [] };
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object") return { type: null, secondaryTypes: [] };
    const record = parsed as Record<string, unknown>;
    const type = typeof record.albumType === "string" && record.albumType.trim()
      ? record.albumType.trim()
      : null;
    const secondaryTypes = Array.isArray(record.secondaryTypes)
      ? record.secondaryTypes.filter((entry): entry is string => typeof entry === "string")
      : [];
    return { type, secondaryTypes };
  } catch {
    return { type: null, secondaryTypes: [] };
  }
}

export function classifyJobRelease(
  job: Pick<DownloadJob, "albumMbid">,
  manifest: ReleaseManifest | null | undefined,
): ReleaseClassification {
  const library = job.albumMbid
    ? parseClassification(libraryAlbumMetaStmt.get(job.albumMbid)?.metadata_json)
    : { type: null, secondaryTypes: [] };
  const secondaryTypes = [
    ...new Set(
      [...(manifest?.secondaryTypes ?? []), ...library.secondaryTypes].map((type) =>
        String(type).trim(),
      ).filter(Boolean),
    ),
  ];
  return {
    type: library.type ?? manifest?.type ?? null,
    secondaryTypes,
  };
}

export function effectiveRulesForJob(job: Pick<DownloadJob, "artistMbid">): MonitorRules {
  try {
    if (job.artistMbid) {
      const effective = readArtistMonitoring(job.artistMbid);
      if (effective?.rules) return effective.rules;
    }
  } catch {
    // Fall through to the global defaults.
  }
  return getMonitoringDefaults().rules;
}

/** Core gate with an explicit cause kind (for callers that already have it). */
export function releaseBlockForAutomated(
  job: Pick<DownloadJob, "albumMbid" | "artistMbid" | "manualReplacementSearch">,
  causeKind: string | null | undefined,
  manifest: ReleaseManifest | null | undefined,
): string | null {
  if (!job.albumMbid) return null;
  if (
    !isAutomatedGrabJob({
      causeKind,
      manualReplacementSearch: job.manualReplacementSearch === true,
    })
  )
    return null;
  return releaseTypeBlockReason(classifyJobRelease(job, manifest), effectiveRulesForJob(job));
}

/**
 * The block reason for an automated job whose requested release is outside
 * the effective rules, or null when the job may proceed (including every
 * user-initiated job).
 */
export function automatedReleaseBlockReason(
  job: DownloadJob,
  manifest: ReleaseManifest | null | undefined,
): string | null {
  return releaseBlockForAutomated(job, downloadCause(job)?.kind ?? null, manifest);
}
