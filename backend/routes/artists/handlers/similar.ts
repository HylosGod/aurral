import { Hono } from "hono";
import * as v from "valibot";
import { dbOps } from "../../../db/helpers/index.ts";
import { getSimilarArtistCards } from "../shared/transform.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { cacheFor } from "../../../middleware/cacheHeaders.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { invalidMbid, queryText } from "../utils.ts";

const similarQuery = v.object({
  limit: v.optional(
    v.pipe(
      v.string(),
      v.transform((limit) => Math.min(Math.max(Number.parseInt(limit, 10) || 7, 1), 20)),
    ),
    "10",
  ),
  artistName: queryText,
});

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/:mbid/similar", cacheFor(300), validate("query", similarQuery), async (c) => {
    const mbid = c.req.param("mbid");
    const { limit, artistName } = c.req.valid("query");
    if (mbid.startsWith("fork-artist-")) {
      // Provider-only artist: related artists from the provider that has a
      // relation list, resolved to MusicBrainz IDs so each card links.
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const forkDb = getForkDb();
      const row = forkDb
        .prepare("SELECT name FROM fork_artists WHERE fork_id = ?")
        .get(mbid) as { name?: string } | undefined;
      const deezer = forkDb
        .prepare(
          "SELECT external_id FROM fork_source_refs WHERE entity_kind='artist' AND entity_fork_id=? AND provider_id='deezer'",
        )
        .get(mbid) as { external_id?: string } | undefined;
      if (!row?.name) return c.json({ artists: [] }, 200);
      const { resolveSimilarArtists } = await import("../../../fork/metadata/artistExtras.ts");
      return c.json({ artists: await resolveSimilarArtists(deezer?.external_id, limit) }, 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);

    const resolvedMbid = dbOps.getArtistOverride(mbid)?.musicbrainzId || mbid;
    const artists = await getSimilarArtistCards(resolvedMbid, { artistName, limit });
    return c.json({ artists }, 200);
  });
