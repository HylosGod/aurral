// Clean-version detection (pure; no I/O). Finds clean/censored/radio-edit
// copies sitting next to explicit copies of the same song, with a confidence
// level and the reasons each one matched.
//
// Signals (combined):
//  - title/version markers: "clean", "clean version", "radio edit", "edited",
//    "censored", ... inside brackets/parentheses or as a " - Clean" suffix,
//    plus album titles and disambiguation/version fields (MusicBrainz, Beets);
//  - explicit flags: Deezer explicit_lyrics / explicit_content_lyrics,
//    Spotify `explicit`, Beets flexible attributes, file tags (iTunes rtng /
//    ITUNESADVISORY: 1/4 explicit, 2 clean);
//  - pairing: same artist + same normalized title (markers stripped) within a
//    duration tolerance, where one copy is explicit and the other isn't.
//
// False positives stay in review and are never auto-selected: songs whose
// name contains "clean" (e.g. "Clean"), and clean copies with no explicit
// partner in the library (clean-only releases).

import type { VersionType } from "./explicitFilter.ts";

export type ExplicitValue = "explicit" | "clean" | "notExplicit";

export type ExplicitFlag = { source: string; value: ExplicitValue };

export type VersionTrack = {
  id: number;
  title: string;
  artist: string | null;
  album: string | null;
  durationMs: number | null;
  path: string | null;
  /** Disambiguation / version strings (MusicBrainz, Beets trackdisambig/albumdisambig...). */
  versionFields: string[];
  flags: ExplicitFlag[];
  /** Version type that applies to this track (artist/genre scopes resolved). */
  versionType: VersionType;
};

export type Confidence = "high" | "medium" | "low";

export type VersionCandidate = {
  trackId: number;
  /** Which side is unwanted under the track's version type. */
  unwanted: "clean" | "explicit";
  confidence: Confidence;
  reasons: string[];
  pairedWith: number | null;
  /** Selected for apply without the user picking it. */
  autoSelect: boolean;
  /** Needs a human look (false-positive risks). */
  review: boolean;
};

const CLEAN_WORDS =
  /\b(clean(?:\s+(?:version|edit|mix|lyrics|album))?|radio\s+(?:edit|version|mix)|edited(?:\s+version)?|censored|super\s+clean)\b/i;
const EXPLICIT_WORDS =
  /\b(explicit(?:\s+version)?|dirty(?:\s+version)?|uncensored|parental\s+advisory)\b/i;
const BRACKETS = /[([{]([^)\]}]*)[)\]}]/g;
const DASH_SUFFIX = /\s+[-–—]\s+([^-–—]+)$/;

type Evidence = { strong: string[]; weak: string[] };

const markerSegments = (title: string) => {
  const segments = [...title.matchAll(BRACKETS)].map((match) => match[1] ?? "");
  const dash = DASH_SUFFIX.exec(title)?.[1];
  if (dash) segments.push(dash);
  return segments;
};

/** Title with version markers and featured-artist brackets removed, for pairing. */
export function normalizeVersionTitle(title: string) {
  let core = title.replace(BRACKETS, (whole, inner: string) =>
    CLEAN_WORDS.test(inner) ||
    EXPLICIT_WORDS.test(inner) ||
    /\b(feat|ft|featuring|with)\b/i.test(inner)
      ? " "
      : whole,
  );
  const dash = DASH_SUFFIX.exec(core);
  if (dash && (CLEAN_WORDS.test(dash[1] ?? "") || EXPLICIT_WORDS.test(dash[1] ?? "")))
    core = core.slice(0, dash.index);
  return core
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export const normalizeArtist = (artist: string | null) =>
  (artist ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/\s+(?:feat\.?|ft\.?|featuring|&|x|,)\s+/)[0]
    ?.replace(/^the\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, "") ?? "";

/** True when a clean-version marker sits in a version group of the title. */
export function hasCleanMarker(title: string) {
  return markerSegments(title).some((part) => CLEAN_WORDS.test(part));
}

function cleanEvidence(track: VersionTrack): Evidence {
  const evidence: Evidence = { strong: [], weak: [] };
  const segment = markerSegments(track.title).find((part) => CLEAN_WORDS.test(part));
  if (segment) evidence.strong.push(`title marked "${segment.trim()}"`);
  const albumSegment = track.album
    ? markerSegments(track.album).find((part) => CLEAN_WORDS.test(part))
    : undefined;
  if (albumSegment) evidence.strong.push(`album marked "${albumSegment.trim()}"`);
  const field = track.versionFields.find((value) => CLEAN_WORDS.test(value));
  if (field) evidence.strong.push(`version/disambiguation "${field}"`);
  for (const flag of track.flags) {
    if (flag.value === "clean") evidence.strong.push(`${flag.source} says clean/edited`);
    if (flag.value === "notExplicit") evidence.weak.push(`${flag.source} says not explicit`);
  }
  return evidence;
}

function explicitEvidence(track: VersionTrack) {
  const reasons: string[] = [];
  const segment = markerSegments(track.title).find((part) => EXPLICIT_WORDS.test(part));
  if (segment) reasons.push(`title marked "${segment.trim()}"`);
  const albumSegment = track.album
    ? markerSegments(track.album).find((part) => EXPLICIT_WORDS.test(part))
    : undefined;
  if (albumSegment) reasons.push(`album marked "${albumSegment.trim()}"`);
  const field = track.versionFields.find((value) => EXPLICIT_WORDS.test(value));
  if (field) reasons.push(`version/disambiguation "${field}"`);
  for (const flag of track.flags)
    if (flag.value === "explicit") reasons.push(`${flag.source} says explicit`);
  return reasons;
}

/** The song's own name contains "clean" (outside any marker), e.g. "Clean" or "Clean Up". */
export function titleNamesClean(title: string) {
  const outside = title.replace(BRACKETS, " ").replace(DASH_SUFFIX, " ");
  return /\bclean\b/i.test(outside);
}

type Classified = {
  track: VersionTrack;
  clean: Evidence;
  explicit: string[];
  namedClean: boolean;
};

const isClean = (entry: Classified) =>
  entry.clean.strong.length > 0 || (entry.clean.weak.length > 0 && entry.explicit.length === 0);

function closestPartner(entry: Classified, partners: Classified[], toleranceMs: number) {
  let best: { partner: Classified; delta: number | null } | null = null;
  for (const partner of partners) {
    const a = entry.track.durationMs;
    const b = partner.track.durationMs;
    const delta = a && b ? Math.abs(a - b) : null;
    if (delta !== null && delta > toleranceMs) continue;
    if (!best || (delta ?? toleranceMs) < (best.delta ?? toleranceMs)) best = { partner, delta };
  }
  return best;
}

function confidenceFor(
  entry: Classified,
  partner: Classified | null,
  unwanted: "clean" | "explicit",
): Confidence {
  if (unwanted === "explicit")
    return partner && entry.explicit.length > 0 && partner.clean.strong.length ? "high" : "medium";
  const strong = entry.clean.strong.length > 0;
  if (strong && partner) return "high";
  if (strong) return "medium";
  if (partner && partner.explicit.length > 0) return "medium";
  return "low";
}

type PartnerMatch = { partner: Classified; delta: number | null };

function partnerReasons(match: PartnerMatch | null, unwanted: "clean" | "explicit") {
  if (!match) {
    return [
      unwanted === "clean"
        ? "no explicit copy in the library (clean-only release?)"
        : "no clean copy in the library",
    ];
  }
  const side = unwanted === "clean" ? "explicit/original" : "clean";
  const gap =
    match.delta === null ? " (duration unknown)" : ` (Δ ${Math.round(match.delta / 1000)}s)`;
  const reasons = [`pairs with ${side} copy #${match.partner.track.id}${gap}`];
  const partnerFlag = match.partner.explicit[0];
  if (unwanted === "clean" && partnerFlag) reasons.push(`partner: ${partnerFlag}`);
  return reasons;
}

function isAutoSelected(
  review: boolean,
  entry: Classified,
  confidence: Confidence,
  includeMedium: boolean,
) {
  if (review || entry.track.versionType === "both") return false;
  return confidence === "high" || (includeMedium && confidence === "medium");
}

function candidateFor(
  entry: Classified,
  match: PartnerMatch | null,
  unwanted: "clean" | "explicit",
  includeMedium: boolean,
): VersionCandidate {
  const partner = match?.partner ?? null;
  const evidence =
    unwanted === "clean" ? [...entry.clean.strong, ...entry.clean.weak] : [...entry.explicit];
  const reasons = [...evidence, ...partnerReasons(match, unwanted)];
  if (entry.namedClean)
    reasons.push('the song\'s own title contains "clean"; may be its name, not a version');
  if (entry.track.versionType === "both") reasons.push("version type is Both: flag only");
  const confidence = confidenceFor(entry, partner, unwanted);
  const review = !partner || entry.namedClean || confidence === "low";
  return {
    trackId: entry.track.id,
    unwanted,
    confidence,
    reasons,
    pairedWith: partner?.track.id ?? null,
    autoSelect: isAutoSelected(review, entry, confidence, includeMedium),
    review,
  };
}

export type DetectOptions = { durationToleranceMs: number; includeMedium: boolean };

function groupTracks(tracks: readonly VersionTrack[]) {
  const groups = new Map<string, Classified[]>();
  for (const track of tracks) {
    const key = `${normalizeArtist(track.artist)}\u0000${normalizeVersionTitle(track.title)}`;
    const classified: Classified = {
      track,
      clean: cleanEvidence(track),
      explicit: explicitEvidence(track),
      namedClean: titleNamesClean(track.title),
    };
    groups.set(key, [...(groups.get(key) ?? []), classified]);
  }
  return groups;
}

function candidateInGroup(entry: Classified, group: Classified[], options: DetectOptions) {
  const wantsClean = entry.track.versionType === "cleanOnly";
  if (!wantsClean && isClean(entry)) {
    const others = group.filter((other) => !isClean(other));
    const match = closestPartner(entry, others, options.durationToleranceMs);
    // A bare "not explicit" flag only counts next to an explicit partner.
    if (entry.clean.strong.length === 0 && !match?.partner.explicit.length) return null;
    return candidateFor(entry, match, "clean", options.includeMedium);
  }
  if (wantsClean && !isClean(entry) && entry.explicit.length > 0) {
    const match = closestPartner(entry, group.filter(isClean), options.durationToleranceMs);
    return match ? candidateFor(entry, match, "explicit", options.includeMedium) : null;
  }
  return null;
}

/** Group by artist + normalized title and pick unwanted copies per the version type. */
export function detectCleanVersions(
  tracks: readonly VersionTrack[],
  options: DetectOptions,
): VersionCandidate[] {
  const candidates = [...groupTracks(tracks).values()].flatMap((group) =>
    group.flatMap((entry) => candidateInGroup(entry, group, options) ?? []),
  );
  return candidates.sort((a, b) => a.trackId - b.trackId);
}

type FlagValue = ExplicitFlag["value"];

// iTunes advisory (rtng / ITUNESADVISORY): 1 or 4 explicit, 2 clean.
const ADVISORY_VALUES: Record<string, FlagValue> = {
  "1": "explicit",
  "4": "explicit",
  explicit: "explicit",
  "2": "clean",
  clean: "clean",
};
// Deezer explicit_content_*: 0 not explicit, 1 explicit, 2 unknown, 3 edited, 4 partial, 5/6 no advice.
const DEEZER_CONTENT_VALUES: Record<string, FlagValue> = {
  "1": "explicit",
  "4": "explicit",
  "3": "clean",
  "0": "notExplicit",
};
const GENERIC_VALUES: Record<string, FlagValue> = {
  "1": "explicit",
  true: "explicit",
  yes: "explicit",
  explicit: "explicit",
  clean: "clean",
  edited: "clean",
  censored: "clean",
  "0": "notExplicit",
  false: "notExplicit",
  no: "notExplicit",
};

function valueTable(source: string) {
  if (/advisory|rtng/i.test(source)) return ADVISORY_VALUES;
  if (/explicit_content/i.test(source)) return DEEZER_CONTENT_VALUES;
  return GENERIC_VALUES;
}

/** Parse an explicit flag value from Deezer/Spotify/Beets/file tags. */
export function explicitValueFrom(source: string, raw: unknown): ExplicitFlag | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const table = valueTable(source);
  const text = String(raw).trim().toLowerCase();
  const value = Object.hasOwn(table, text) ? table[text] : undefined;
  return value ? { source, value } : null;
}
