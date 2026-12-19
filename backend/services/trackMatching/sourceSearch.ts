// Source-search integration glue.
//
// Every download source routes its raw search results through here:
//   raw results → provider adapter (evidence + canonical candidates)
//     → semantic pre-filter
//     → native release and recording decisions
//     → per-candidate decisions
//
// `hasUsableSearchCandidates` is the cheap early-exit used while queries are
// still running. `buildSourceCandidates` evaluates the complete search pool.

import { buildTrackRequest, type SearchTrackRequest } from "./trackIdentity.ts";
import {
  prefilterCandidates,
  evaluateTrackCandidates,
  type CandidateEvaluation,
  type RawSearchResult,
  type SearchResult,
  type TrackEvaluation,
} from "./decisionEngine.ts";
import { buildSoulseekCandidates } from "./providers/soulseekProvider.ts";
import { hasCleanVersionMarker } from "./semanticPolicy.ts";

export async function buildSourceCandidates<Raw extends RawSearchResult = RawSearchResult>({
  source,
  results,
  candidates,
  request,
  context,
  options = {},
}: {
  source?: string;
  results?: Raw[];
  candidates?: Raw[];
  request?: SearchTrackRequest;
  context?: Parameters<typeof buildTrackRequest>[0];
  options?: Parameters<typeof buildSoulseekCandidates>[2];
} = {}) {
  const trackRequest = request || buildTrackRequest(context);
  const rawResults = results ?? candidates ?? [];
  if (source === "soulseek") {
    const built = buildSoulseekCandidates(rawResults, trackRequest, options);
    const evaluation = await evaluateTrackCandidates({
      request: trackRequest,
      source,
      candidates: built.candidates,
      providerEvidence: built.providerEvidence,
    });
    return keepExplicitOnly(trackRequest, evaluation);
  }
  const evaluation = await evaluateTrackCandidates({
    request: trackRequest,
    source,
    candidates: rawResults,
  });
  return keepExplicitOnly(trackRequest, evaluation);
}

// A clean-version replacement must not accept another clean copy. Only a
// version marker counts ("Song (Clean)"); the song's own name may be "Clean",
// and a bare title match must not throw away a good candidate.
function keepExplicitOnly<Raw extends RawSearchResult>(
  request: SearchTrackRequest,
  evaluation: TrackEvaluation<Raw>,
) {
  if (request.requireExplicit !== true) return evaluation;
  const evaluations = evaluation.evaluations.filter((entry) => {
    const candidate = entry.candidate;
    return ![candidate.title, candidate.filenameTitle].some(hasCleanVersionMarker);
  });
  if (evaluations.length === evaluation.evaluations.length) return evaluation;
  const best = evaluations[0] || null;
  return {
    ...evaluation,
    decision: best?.decision || "reject",
    recommendation: best?.recommendation || "none",
    evaluations,
    summary: {
      ...evaluation.summary,
      decision: best?.decision || "reject",
      recommendation: best?.recommendation || "none",
      bestCandidateIndex: best?.candidateIndex ?? null,
      runnerUpCandidateIndex: evaluations[1]?.candidateIndex ?? null,
    },
  };
}

// Node-only pre-filter used for early-exit checks while searches run.
// Applies the same contradictions, identifier conflicts, noise, and lock
// gates as the full evaluation so early exits agree with final decisions.
export function hasUsableSearchCandidates({
  source,
  results = [],
  request,
  context,
}: {
  source?: string;
  results?: SearchResult[];
  request?: SearchTrackRequest;
  context?: Parameters<typeof buildTrackRequest>[0];
} = {}) {
  const trackRequest = request || buildTrackRequest(context);
  if (!trackRequest.trackName) return false;
  return prefilterCandidates({ request: trackRequest, source, candidates: results }).some(
    (entry) => !entry.rejected,
  );
}

// Payload shape the download orchestrators carry between phases.
export function toPipelineCandidate<Raw extends RawSearchResult>(
  evaluation: CandidateEvaluation<Raw>,
) {
  return {
    raw: evaluation.candidate.raw,
    candidate: evaluation.candidate,
    resolvedAlbumName: evaluation.candidate.album || null,
    evaluation: {
      decision: evaluation.decision,
      distance: evaluation.distance,
      recommendation: evaluation.recommendation || null,
      gap: null,
      reasons: evaluation.reasons,
      penalties: {},
      aurralEvidence: evaluation.aurralEvidence,
      contradictions: evaluation.contradictions,
    },
  };
}

// Candidates the orchestrator may attempt, in decision order.
export function usableEvaluationEntries<Raw extends RawSearchResult>(
  evaluation: TrackEvaluation<Raw> | null | undefined,
) {
  // Review-tier candidates are usable as a last resort: the orchestrator
  // tries them after every accept/verify candidate, under strict
  // post-download validation, before failing the source.
  return (evaluation?.evaluations || []).filter((entry) =>
    ["accept", "verify", "review"].includes(entry.decision),
  );
}
