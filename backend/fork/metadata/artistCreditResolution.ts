// Decide whether a combined artist credit is one artist (a group like Earth,
// Wind & Fire) or several collaborators (Kanye West & Jay-Z), using every
// enabled metadata provider as a vote. Pure logic; the route supplies search.

import { getNormalizedText } from "../../services/providers/metadataRanking.ts";

export type ArtistSearchEvidence = {
  providerId: string;
  names: string[];
  error?: string;
};

export type ArtistSearch = (query: string) => Promise<ArtistSearchEvidence[]>;

export type CreditResolution = {
  credit: string;
  parts: string[];
  recommendation: "group" | "collaboration" | "review";
  /** The artist a release should file under. */
  owner: string | null;
  /** Every artist catalog the release should appear in. */
  catalogs: string[];
  albumHandling: "singleArtist" | "bothArtists" | "needsReview";
  providers: {
    providerId: string;
    fullMatches: string[];
    partMatches: Record<string, string[]>;
    error?: string;
  }[];
  notes: string[];
};

const CREDIT_JOINER = /\s*(?:&|\+|;|·|\band\b|\bfeat\.?\b|\bfeaturing\b|\bwith\b|×)\s*/i;
const COMMA_JOINER = /\s*,\s*/;

const unique = (values: string[]) => {
  const seen = new Set<string>();
  return values
    .map((value) => value.trim())
    .filter((value) => {
      const key = value.toLowerCase();
      if (!value || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

/** Candidate artists in a credit, without deciding which ones are real yet. */
export function creditParts(credit: string) {
  const value = String(credit).trim();
  if (!value) return [];
  const commaCount = (value.match(/,/g) ?? []).length;
  const chunks = commaCount >= 2 ? value.split(COMMA_JOINER) : [value];
  return unique(chunks.flatMap((chunk) => chunk.split(CREDIT_JOINER)));
}

const exactNames = (names: string[], wanted: string) => {
  const key = getNormalizedText(wanted);
  return unique(names.filter((name) => key && getNormalizedText(name) === key));
};

/**
 * Providers vote independently. A full-credit match on two or more providers
 * is a group; no full match but every part matched is a collaboration; a
 * disagreement is left for review instead of guessing.
 */
export async function resolveArtistCredit(
  rawCredit: string,
  search: ArtistSearch,
): Promise<CreditResolution> {
  const credit = String(rawCredit).trim();
  const parts = creditParts(credit);
  const full = await search(credit);
  const perPart = await Promise.all(
    parts.map(async (part) => ({ part, evidence: await search(part) })),
  );

  const providerIds = unique([
    ...full.map((entry) => entry.providerId),
    ...perPart.flatMap(({ evidence }) => evidence.map((entry) => entry.providerId)),
  ]);
  const providers = providerIds.map((providerId) => {
    const fullEntry = full.find((entry) => entry.providerId === providerId);
    const partMatches: Record<string, string[]> = {};
    for (const { part, evidence } of perPart) {
      const match = evidence.find((candidate) => candidate.providerId === providerId);
      const names = exactNames(match?.names ?? [], part);
      if (names.length) partMatches[part] = names;
    }
    return {
      providerId,
      fullMatches: exactNames(fullEntry?.names ?? [], credit),
      partMatches,
      ...(fullEntry?.error && { error: fullEntry.error }),
    };
  });

  const fullProviders = providers.filter((entry) => entry.fullMatches.length > 0).length;
  const resolvedParts = parts.filter((part) =>
    providers.some((entry) => (entry.partMatches[part] ?? []).length > 0),
  );
  const allParts = parts.length > 1 && resolvedParts.length === parts.length;

  let recommendation: CreditResolution["recommendation"] = "review";
  if (fullProviders >= 2) recommendation = "group";
  else if (fullProviders === 1 && !allParts) recommendation = "group";
  else if (fullProviders === 0 && allParts) recommendation = "collaboration";

  const notes: string[] = [];
  if (parts.length < 2) notes.push("The credit does not name several artists.");
  if (fullProviders > 0 && allParts) {
    notes.push("The full credit and its parts both exist; confirm before splitting.");
  }
  if (fullProviders === 0 && !allParts) {
    notes.push("No provider recognized the full credit or every part.");
  }

  return {
    credit,
    parts,
    recommendation,
    ...creditOutcome(recommendation, credit, parts),
    providers,
    notes,
  };
}

function creditOutcome(
  recommendation: CreditResolution["recommendation"],
  credit: string,
  parts: string[],
): Pick<CreditResolution, "owner" | "catalogs" | "albumHandling"> {
  if (recommendation === "collaboration") {
    return { owner: parts[0] ?? null, catalogs: parts, albumHandling: "bothArtists" };
  }
  if (recommendation === "group") {
    return { owner: credit, catalogs: [credit], albumHandling: "singleArtist" };
  }
  return { owner: null, catalogs: [], albumHandling: "needsReview" };
}
