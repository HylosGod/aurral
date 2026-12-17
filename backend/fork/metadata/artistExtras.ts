// Discovery extras for provider-only artists, shared by the artist page and
// the similar-artists endpoint so the two can never disagree.

import { buildImageProxyUrl } from "../../services/imageProxyService.ts";

export type SimilarArtistEntry = {
  id: string;
  name: string;
  image: string | null;
  match: number;
};

/**
 * Related artists from the provider that has a relation list, resolved to
 * MusicBrainz artist IDs so every card links to a real artist page.
 */
export async function resolveSimilarArtists(
  deezerArtistId: string | null | undefined,
  limit = 10,
): Promise<SimilarArtistEntry[]> {
  const id = String(deezerArtistId ?? "").trim();
  if (!id) return [];
  const [{ deezerGetRelatedArtists }, { searchArtists }] = await Promise.all([
    import("../../services/apiClients/deezer.ts"),
    import("../../services/providers/metadataProvider.ts"),
  ]);
  const related = (await deezerGetRelatedArtists(id, { limit })).slice(0, limit);
  const resolved = await Promise.all(
    related.map(async (entry) => {
      const found = await searchArtists(entry.name, { limit: 3 }).catch(() => ({ items: [] }));
      const match =
        found.items.find(
          (candidate) => candidate.name.toLowerCase() === entry.name.toLowerCase(),
        ) ?? found.items[0];
      return match
        ? {
            id: match.id,
            name: match.name,
            image: entry.image ? buildImageProxyUrl(entry.image) : null,
            match: 75,
          }
        : null;
    }),
  );
  return resolved.flatMap((entry) => (entry ? [entry] : []));
}
