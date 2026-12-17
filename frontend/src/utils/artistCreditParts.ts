// Splits a combined artist credit into the individual names it lists, so each
// one can link to its own artist page.
//
//   "Jack Harlow Feat. DaBaby, Tory Lanez & Lil Wayne"
//     -> ["Jack Harlow", "DaBaby", "Tory Lanez", "Lil Wayne"]
//   "Metro Boomin, A$AP Rocky & Roisee" (3 artist MBIDs on the file)
//     -> ["Metro Boomin", "A$AP Rocky", "Roisee"]
//
// Ambiguous separators (commas, "&") only split when the track's own artist
// MBID list confirms the count, so "Earth, Wind & Fire" or "Tyler, The
// Creator" stay whole. feat./ft./with/; always split.

const EXPLICIT_JOINER = /\s*(?:;|\s+(?:feat\.?|ft\.?|featuring|with)\s+)\s*/i;
const FEATURED_LIST = /\s*(?:,|&|\+|\/|\band\b|\bx\b|×)\s*/i;
const FULL_LIST = /\s*(?:,|;|&|\+|·|\/|\band\b|\bx\b|×|\s+(?:feat\.?|ft\.?|featuring|with)\s+)\s*/i;

const unique = (parts: string[]) => {
  const seen = new Set<string>();
  return parts
    .map((part) => part.trim())
    .filter((part) => {
      const key = part.toLowerCase();
      if (!part || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

export function artistCreditParts(
  label: string | null | undefined,
  artistMbidCount = 0,
): string[] {
  const value = String(label ?? "").trim();
  if (!value) return [];
  // Trust commas and "&" only when the file's MBIDs agree with the split.
  if (artistMbidCount >= 2) {
    const all = unique(value.split(FULL_LIST));
    if (all.length === artistMbidCount) return all;
  }
  const [lead, ...featuredChunks] = value.split(EXPLICIT_JOINER);
  const parts = [String(lead ?? "")];
  for (const chunk of featuredChunks) parts.push(...chunk.split(FEATURED_LIST));
  const conservative = unique(parts);
  // No MBIDs to confirm a comma list: "Metro Boomin, A$AP Rocky & Roisee" is
  // clearly several names, "Earth, Wind & Fire" is one. Real names usually
  // have two words; band names like "Earth" do not.
  if (conservative.length === 1 && (value.match(/,/g) ?? []).length >= 2) {
    const attempt = unique(value.split(FULL_LIST));
    const wordy = attempt.filter((part) => part.trim().split(/\s+/).length >= 2).length;
    if (attempt.length > 1 && wordy * 2 >= attempt.length) return attempt;
  }
  return conservative;
}
