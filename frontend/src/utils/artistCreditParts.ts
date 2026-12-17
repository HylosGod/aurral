// Splits a combined artist credit into the individual names it lists, so each
// one can link to its own artist page.
//
//   "Jack Harlow Feat. DaBaby, Tory Lanez & Lil Wayne"
//     -> ["Jack Harlow", "DaBaby", "Tory Lanez", "Lil Wayne"]
//
// The main artist is only split on explicit joiners, so "Earth, Wind & Fire"
// or "Simon & Garfunkel" stay whole. The featured tail is a list, so commas,
// "&" and "and" separate names there.

const EXPLICIT_JOINER = /\s*(?:;|\s+(?:feat\.?|ft\.?|featuring|with)\s+)\s*/i;
const FEATURED_LIST = /\s*(?:,|&|\+|\/|\band\b|\bx\b|×)\s*/i;

export function artistCreditParts(label: string | null | undefined): string[] {
  const value = String(label ?? "").trim();
  if (!value) return [];
  const [lead, ...featuredChunks] = value.split(EXPLICIT_JOINER);
  const parts = [String(lead ?? "").trim()];
  for (const chunk of featuredChunks) parts.push(...chunk.split(FEATURED_LIST));
  const seen = new Set<string>();
  return parts
    .map((part) => part.trim())
    .filter((part) => {
      const key = part.toLowerCase();
      if (!part || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
