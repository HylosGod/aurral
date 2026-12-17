import { Hono, type Context } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { artistReleaseKind } from "../../../../lib/artistDiscography.ts";
import { logger } from "../../../services/logger.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { cacheFor } from "../../../middleware/cacheHeaders.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  appearsOnLimitQuery,
  buildArtistRequestKey,
  invalidMbid,
  queryText,
  releaseTypesQuery,
} from "../utils.ts";
import {
  getArtistByMbid,
  isMetadataNotFoundError,
} from "../../../services/providers/metadataProvider.ts";
import {
  getDirectOrCachedArtistImages,
  invalidateArtistImage,
} from "../../../services/imageService.ts";
import { withCoverUrls } from "../../../services/releaseGroupCoverService.ts";
import { buildImageProxyUrl } from "../../../services/imageProxyService.ts";
import {
  getArtistTagPayload,
  listedReleaseGroup,
  buildArtistBase,
  toAppearsOnReleaseGroup,
  toArtistReleaseGroup,
  toArtistTopTracks,
  toDirectSimilarArtists,
} from "../shared/transform.ts";
import { asAppError, errorResponseText } from "../../../../lib/errors.ts";
import { isErrorStatus } from "../../shared/errorStatus.ts";

function filterByReleaseTypes<T extends { type: string; secondaryTypes?: string[] }>(
  albums: T[],
  selectedReleaseTypes: string[] | null,
) {
  if (!selectedReleaseTypes?.length) return albums;
  const allowed = new Set(selectedReleaseTypes);
  return albums.filter(
    (album) => allowed.has(album.type) || (album.secondaryTypes ?? []).some((t) => allowed.has(t)),
  );
}

function emptyArtistDetails(artistName: string, resolvedMbid: string, discographyOnly: boolean) {
  return {
    ...buildArtistBase(artistName || "Unknown Artist", resolvedMbid),
    tags: [],
    genres: [],
    images: [],
    similar: [],
    topTracks: [],
    "release-groups": [],
    "appears-on-release-groups": [],
    "appears-on-has-more": false,
    "release-group-count": 0,
    "release-count": 0,
    ...(discographyOnly && { hasArchive: false }),
  };
}

function compareArchiveAlbums(
  left: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  right: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  sort: "date" | "name" | "popularity",
  dir: "asc" | "desc",
) {
  const titleOrder = left.title.localeCompare(right.title);
  let order: number;
  if (sort === "name") order = titleOrder;
  else if (sort === "popularity") order = left.listeners - right.listeners;
  else order = (left.firstReleaseDate ?? "").localeCompare(right.firstReleaseDate ?? "");
  return (dir === "asc" ? order : -order) || titleOrder || left.id.localeCompare(right.id);
}

type ReleaseGroupEntry = ReturnType<typeof toArtistReleaseGroup>;

/**
 * Releases only the fork's metadata providers know (Deezer, Discogs, Spotify,
 * Beets...), as release-group entries. They open the same album page through
 * their fork album ID.
 */
async function providerReleaseGroups(
  artistName: string,
  artistMbid: string,
  signal?: AbortSignal,
): Promise<ReleaseGroupEntry[]> {
  const [{ createProviderRegistry }, { resolveProviderCatalog }, { albumForkId }] =
    await Promise.all([
      import("../../../fork/metadata/index.ts"),
      import("../../../fork/metadata/fallback.ts"),
      import("../../../fork/metadata/fallbackCache.ts"),
    ]);
  const { getForkDb } = await import("../../../fork/db/forkDb.ts");
  const catalog = await resolveProviderCatalog(createProviderRegistry(), {
    artistName,
    artistMbid,
    cacheDb: getForkDb(),
    signal,
  });
  return catalog.albums.map((album) => ({
    id: albumForkId(catalog.forkId, album),
    title: album.title || "",
    "first-release-date": album.releaseDate || null,
    "primary-type": album.primaryType || "Album",
    "secondary-types": [] as string[],
    typeKnown: true,
    rating: null,
    listenerCount: null,
    coverUrl: album.coverUrl ? buildImageProxyUrl(album.coverUrl) : null,
    "artist-credit": [
      { name: artistName, artist: { id: artistMbid, name: artistName } },
    ],
    "fork-provider-only": true,
  }));
}

/**
 * Funnel every source together: MusicBrainz entries stay first and richer,
 * provider-only releases are appended once (same album title = same entry,
 * edition suffixes ignored).
 */
async function mergeProviderReleaseGroups(
  entries: ReleaseGroupEntry[],
  {
    artistName,
    artistMbid,
    signal,
  }: { artistName: string; artistMbid: string | null; signal?: AbortSignal },
): Promise<ReleaseGroupEntry[]> {
  if (!artistName || !artistMbid) return entries;
  const { canonicalAlbumTitle } = await import("../../../fork/metadata/resolveAlbum.ts");
  const extras = await providerReleaseGroups(artistName, artistMbid, signal).catch(
    (error: unknown) => {
      logger.warn("artists", "Provider catalogue merge failed", {
        artistMbid,
        message: error instanceof Error ? error.message : String(error),
      });
      return [] as ReleaseGroupEntry[];
    },
  );
  if (!extras.length) return entries;
  const known = new Set(entries.map((entry) => canonicalAlbumTitle(entry.title)));
  const merged = [...entries];
  for (const extra of extras) {
    const key = canonicalAlbumTitle(extra.title);
    if (!key || known.has(key)) continue;
    known.add(key);
    merged.push(extra);
  }
  // Newest first, like the rest of the discography; undated entries last.
  return merged.sort((left, right) =>
    String(right["first-release-date"] ?? "").localeCompare(
      String(left["first-release-date"] ?? ""),
    ),
  );
}

function buildReleaseGroupsForArtist(
  metadataArtist: Awaited<ReturnType<typeof getArtistByMbid>> | null,
  name: string,
  selectedReleaseTypes: string[] | null,
  discographyOnly: boolean,
) {
  const albums = filterByReleaseTypes(metadataArtist?.albums ?? [], selectedReleaseTypes);
  const discography = discographyOnly
    ? albums.filter((album) => artistReleaseKind(album) !== "archive")
    : albums;
  const artistCredit = metadataArtist
    ? { id: metadataArtist.id, name: metadataArtist.name || name }
    : null;
  const releaseGroups = artistCredit
    ? discography.map((album) => toArtistReleaseGroup(album, artistCredit))
    : [];
  return {
    releaseGroups: withCoverUrls(releaseGroups, listedReleaseGroup),
    hasArchive: discography.length < albums.length,
  };
}

async function loadArtistDetails(
  mbid: string,
  {
    cacheMbid,
    artistName,
    coreOnly,
    discographyOnly,
    selectedReleaseTypes,
    appearsOnLimit,
    signal,
  }: {
    cacheMbid: string;
    artistName: string;
    coreOnly: boolean;
    discographyOnly: boolean;
    selectedReleaseTypes: string[] | null;
    appearsOnLimit: number | null;
    signal?: AbortSignal;
  },
) {
  const metadataArtist = await getArtistByMbid(mbid).catch(() => null);
  const name = artistName || metadataArtist?.name || "Unknown Artist";
  const { releaseGroups: baseReleaseGroups, hasArchive } = buildReleaseGroupsForArtist(
    metadataArtist,
    name,
    selectedReleaseTypes,
    discographyOnly,
  );
  const releaseGroups = coreOnly
    ? baseReleaseGroups
    : await mergeProviderReleaseGroups(baseReleaseGroups, {
        artistName: metadataArtist?.name || name,
        artistMbid: metadataArtist?.id || mbid,
        signal,
      });
  const totalAppearsOn = metadataArtist?.appearsOn ?? [];
  const appearsOnSlice = coreOnly ? [] : totalAppearsOn.slice(0, appearsOnLimit ?? 24);
  const tagPayload = getArtistTagPayload(metadataArtist);
  return {
    ...buildArtistBase(name, mbid, metadataArtist),
    tags: tagPayload.tags,
    genres: tagPayload.genres,
    images: getDirectOrCachedArtistImages(cacheMbid, metadataArtist?.images),
    similar: toDirectSimilarArtists(metadataArtist),
    topTracks: toArtistTopTracks(metadataArtist, name),
    "release-groups": releaseGroups,
    "appears-on-release-groups": withCoverUrls(
      appearsOnSlice.map(toAppearsOnReleaseGroup),
      listedReleaseGroup,
    ),
    "appears-on-has-more": !coreOnly && totalAppearsOn.length > appearsOnSlice.length,
    "release-group-count": releaseGroups.length,
    "release-count": releaseGroups.length,
    ...(discographyOnly && { hasArchive }),
  };
}

const pendingArtistRequests = new Map<string, ReturnType<typeof loadArtistDetails>>();

async function resolvePendingArtistDetails<E extends AppEnv>(
  c: Context<E>,
  pending: ReturnType<typeof loadArtistDetails>,
) {
  try {
    return c.json(await pending, 200);
  } catch (error) {
    const failure = asAppError(error);
    const status = failure?.response?.status;
    return c.json(
      {
        error: "Failed to fetch artist details",
        message: errorResponseText(failure, "error") || failure?.message,
      },
      isErrorStatus(status) ? status : 500,
    );
  }
}

const detailsQuery = v.object({
  artistName: queryText,
  mode: v.pipe(queryText, v.toLowerCase()),
  releaseTypes: releaseTypesQuery,
  appearsOnLimit: appearsOnLimitQuery,
  refresh: queryText,
});

const archiveQuery = v.object({
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120)), ""),
  page: v.optional(v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(1)), "1"),
  sort: v.optional(v.picklist(["date", "name", "popularity"]), "date"),
  dir: v.optional(v.picklist(["asc", "desc"])),
});

const archivePageSize = 24;
const archiveSearchWords = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .match(/[\p{Letter}\p{Number}]+/gu) ?? [];

const overridesBody = v.object({
  musicbrainzId: v.nullish(v.pipe(v.string(), v.trim())),
  deezerArtistId: v.nullish(
    v.pipe(
      v.union([v.string(), v.number()]),
      v.transform((id) => String(id).trim()),
    ),
  ),
});

async function fetchAndDeduplicateArtistDetails(
  mbid: string,
  query: v.InferOutput<typeof detailsQuery>,
  requestKey: string,
  signal?: AbortSignal,
) {
  const resolvedMbid = dbOps.getArtistOverride(mbid)?.musicbrainzId || mbid;
  const responseMode = query.mode || "full";
  const discographyOnly = responseMode === "discography";
  const fetchPromise = loadArtistDetails(resolvedMbid, {
    cacheMbid: mbid,
    artistName: query.artistName,
    coreOnly: responseMode === "core",
    discographyOnly,
    selectedReleaseTypes: query.releaseTypes ?? null,
    appearsOnLimit: query.appearsOnLimit ?? null,
    signal,
  });
  pendingArtistRequests.set(requestKey, fetchPromise);
  try {
    return await fetchPromise;
  } catch {
    return emptyArtistDetails(query.artistName, resolvedMbid, discographyOnly);
  } finally {
    pendingArtistRequests.delete(requestKey);
  }
}

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/", (c) =>
    c.json(
      {
        error: "Not found",
        message: "Use /api/artists/:mbid to get artist details, or /api/search/artists to search",
      },
      404,
    ),
  )
  .get("/:mbid/overrides", requireAuth, (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
    const override = dbOps.getArtistOverride(mbid);
    return c.json(
      {
        mbid,
        musicbrainzId: override?.musicbrainzId || null,
        deezerArtistId: override?.deezerArtistId || null,
      },
      200,
    );
  })
  .put("/:mbid/overrides", requireAuth, validate("json", overridesBody), (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);

    const body = c.req.valid("json");
    const musicbrainzId = body.musicbrainzId || null;
    const deezerArtistId = body.deezerArtistId || null;

    if (musicbrainzId && !UUID_REGEX.test(musicbrainzId)) {
      return c.json(
        {
          error: "Invalid MusicBrainz ID format",
          message: `"${musicbrainzId}" is not a valid MusicBrainz ID. MBIDs must be UUIDs.`,
        },
        400,
      );
    }

    if (deezerArtistId && !/^\d+$/.test(deezerArtistId)) {
      return c.json(
        {
          error: "Invalid Deezer artist ID",
          message: `"${deezerArtistId}" must be a numeric Deezer artist ID.`,
        },
        400,
      );
    }

    if (!musicbrainzId && !deezerArtistId) {
      dbOps.deleteArtistOverride(mbid);
      invalidateArtistImage(mbid);
      return c.json({ mbid, musicbrainzId: null, deezerArtistId: null }, 200);
    }

    const saved = dbOps.setArtistOverride(mbid, { musicbrainzId, deezerArtistId });
    invalidateArtistImage(mbid);
    return c.json(saved, 200);
  })
  .get("/:mbid/archive", cacheFor(300), validate("query", archiveQuery), async (c) => {
    const mbid = c.req.param("mbid");
    if (mbid.startsWith("fork-artist-")) return c.json({ items: [], page: 1, pageCount: 1, total: 0 }, 200);
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
    const {
      page: requestedPage,
      q,
      sort,
      dir = sort === "name" ? "asc" : "desc",
    } = c.req.valid("query");
    const resolvedMbid = dbOps.getArtistOverride(mbid)?.musicbrainzId || mbid;
    try {
      const artist = await getArtistByMbid(resolvedMbid, { signal: c.req.raw.signal });
      const words = archiveSearchWords(q);
      const matching = artist.albums.filter((album) => {
        if (artistReleaseKind(album) !== "archive") return false;
        if (!words.length) return true;
        const text = archiveSearchWords(`${album.title} ${album.firstReleaseDate ?? ""}`).join(" ");
        return words.every((word) => text.includes(word));
      });
      const total = matching.length;
      const pageCount = Math.ceil(total / archivePageSize);
      const page = Math.min(requestedPage, Math.max(pageCount, 1));
      const offset = (page - 1) * archivePageSize;
      const items = matching
        .sort((left, right) => compareArchiveAlbums(left, right, sort, dir))
        .slice(offset, offset + archivePageSize)
        .map((album) => toArtistReleaseGroup(album, artist));
      return c.json(
        { items: withCoverUrls(items, listedReleaseGroup), page, pageCount, total },
        200,
      );
    } catch (error) {
      if (isMetadataNotFoundError(error)) return c.json({ error: "Artist not found" }, 404);
      return c.json({ error: "Couldn't load the release archive" }, 503);
    }
  })
  .get("/:mbid", cacheFor(300), validate("query", detailsQuery), async (c) => {
    try {
      const mbid = c.req.param("mbid");
      if (mbid.startsWith("fork-artist-")) {
        const { getForkDb } = await import("../../../fork/db/forkDb.ts");
        const forkDb = getForkDb();
        const resolveCatalog = async (artistName: string, refresh: boolean) => {
          // Re-query every enabled provider and rewrite the cached catalog.
          const [{ createProviderRegistry }, { resolveArtistCatalog }] = await Promise.all([
            import("../../../fork/metadata/index.ts"),
            import("../../../fork/metadata/fallback.ts"),
          ]);
          await resolveArtistCatalog(createProviderRegistry(), artistName, {
            cacheDb: forkDb,
            refresh,
          }).catch(() => null);
        };
        let forkId = mbid;
        let row = forkDb.prepare("SELECT name FROM fork_artists WHERE fork_id = ?").get(forkId) as { name?: string } | undefined;
        // A library artist without an MBID reaches the hero page by name.
        if (!row?.name && forkId.startsWith("fork-artist-name:")) {
          const requestedName = decodeURIComponent(forkId.slice("fork-artist-name:".length)).trim();
          if (!requestedName) return c.json({ error: "Artist not found" }, 404);
          await resolveCatalog(requestedName, true);
          const found = forkDb
            .prepare("SELECT fork_id, name FROM fork_artists WHERE lower(name) = lower(?) ORDER BY refreshed_at DESC LIMIT 1")
            .get(requestedName) as { fork_id?: string; name?: string } | undefined;
          if (found?.fork_id) {
            forkId = String(found.fork_id);
            row = found;
          }
        }
        if (!row?.name) return c.json({ error: "Artist not found" }, 404);
        if (c.req.valid("query").refresh === "true") {
          await resolveCatalog(String(row.name), true);
        }
        const artistRow = forkDb.prepare("SELECT * FROM fork_artists WHERE fork_id = ?").get(forkId) as any;
        const albumRows = forkDb.prepare("SELECT * FROM fork_albums WHERE artist_fork_id = ? ORDER BY release_date desc, title").all(forkId) as any[];
        const artistName = String(artistRow?.name || row.name);
        const imageUrl = artistRow?.image_url ? String(artistRow.image_url) : null;
        let genres: string[] = [];
        try { const g = JSON.parse(String(artistRow?.genres_json || "[]")); if (Array.isArray(g)) genres = g.filter((x: any) => typeof x === "string"); } catch {}
        // best-effort: upgrade missing/low-res covers from Deezer (fixes wrong Discogs thumbs)
        const releaseGroups = await Promise.all(albumRows.map(async (a: any) => {
          let cover = a.cover_url ? String(a.cover_url) : null;
          if (cover && cover.includes('discogs.com')) {
            cover = cover.replace(/\/h:150\/w:150\//,'/h:600/w:600/').replace(/\/h:250\/w:250\//,'/h:600/w:600/');
          }
          const bad = !cover || (cover.includes('discogs.com') && /\/h:(150|250)\/w:(150|250)\//.test(String(a.cover_url||'')));
          if (bad) {
            try {
              const refs = forkDb.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(String(a.fork_id)) as any[];
              let dz = refs.find((r:any)=>r.provider_id==='deezer');
              const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
              let deezerAlbumId = dz?.external_id ? String(dz.external_id) : null;
              if (!deezerAlbumId) {
                const q = `artist:"${String(artistName).replace(/"/g,'')}" album:"${String(a.title||'').replace(/"/g,'')}"`;
                const sr:any = await deezerSend(`/search/album`, { timeoutMs: 8000, query: { q, limit: 5 } });
                const candidates = Array.isArray(sr?.data) ? sr.data : [];
                const want = String(a.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'');
                const match = candidates.find((c:any)=> String(c?.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'')===want) || candidates[0];
                if (match?.id) {
                  deezerAlbumId = String(match.id);
                  try { forkDb.prepare(`INSERT OR IGNORE INTO fork_source_refs (entity_kind, entity_fork_id, provider_id, external_id, url) VALUES ('album', ?, 'deezer', ?, ?)`).run(String(a.fork_id), deezerAlbumId, `https://www.deezer.com/album/${deezerAlbumId}`); } catch {}
                }
                const cCover = match?.cover_xl || match?.cover_big || match?.cover_medium || null;
                if (cCover) cover = String(cCover);
              } else {
                const data:any = await deezerSend(`/album/${encodeURIComponent(deezerAlbumId)}`, { timeoutMs: 8000, query: {} });
                cover = String(data?.cover_xl || data?.cover_big || data?.cover_medium || cover || '') || cover;
              }
              if (cover && cover !== a.cover_url) {
                try { forkDb.prepare(`UPDATE fork_albums SET cover_url=? WHERE fork_id=?`).run(cover, String(a.fork_id)); } catch {}
              }
            } catch {}
          }
          return {
            id: String(a.fork_id),
            mbid: a.mbid ? String(a.mbid) : String(a.fork_id),
            "release-group-mbid": a.mbid ? String(a.mbid) : String(a.fork_id),
            title: String(a.title || "Untitled Release"),
            "primary-type": String(a.primary_type || "Album"),
            "secondary-types": [],
            "first-release-date": a.release_date ? String(a.release_date) : null,
            "release-count": 0,
            "total-track-count": a.track_count ?? null,
            "artist-id": forkId,
            "artist-name": artistName,
            artists: [{ id: forkId, name: artistName }],
            images: cover ? [{ kind: "Cover", url: cover }] : [],
            "in-library": false,
          };
        }));
        // The standard artist page, filled from the providers: popular
        // tracks, fans also like, appeared on and the About biography.
        const artistRefs = forkDb
          .prepare(
            `SELECT provider_id, external_id, url FROM fork_source_refs
             WHERE entity_kind='artist' AND entity_fork_id=? ORDER BY provider_id`,
          )
          .all(forkId) as { provider_id: string; external_id: string; url: string | null }[];
        const deezerRef = artistRefs.find((ref) => ref.provider_id === "deezer");
        const providerArtist = {
          name: artistName,
          mbid: artistRow?.mbid ? String(artistRow.mbid) : null,
          imageUrl,
          genres,
          sources: artistRefs.map((ref) => ({
            providerId: String(ref.provider_id),
            externalId: String(ref.external_id),
            url: ref.url ? String(ref.url) : null,
          })),
        };

        let topTracks: {
          id: string;
          title: string;
          duration_ms: number | null;
          album: string | null;
          albumMbid: string | null;
          trackMbid: string | null;
          artworkUrl: string | null;
          preview_url: string | null;
        }[] = [];
        try {
          const { deezerGetArtistTopTrackList } = await import(
            "../../../services/apiClients/deezer.ts"
          );
          const list = await deezerGetArtistTopTrackList(artistName, {
            limit: 20,
            deezerArtistId: deezerRef?.external_id ?? null,
          });
          topTracks = list.map((track) => ({
            id: `deezer:${artistName}:${track.name}`,
            title: track.name,
            duration_ms: track.durationMs ?? null,
            album: track.albumName ?? null,
            albumMbid: null,
            trackMbid: null,
            artworkUrl: track.artworkUrl ? buildImageProxyUrl(track.artworkUrl) : null,
            preview_url: track.previewUrl ?? null,
          }));
        } catch {
          topTracks = [];
        }

        let similar: { id: string; name: string; image: string | null; match: number }[] = [];
        try {
          if (deezerRef?.external_id) {
            const [{ deezerGetRelatedArtists }, { searchArtists }] = await Promise.all([
              import("../../../services/apiClients/deezer.ts"),
              import("../../../services/providers/metadataProvider.ts"),
            ]);
            const related = (
              await deezerGetRelatedArtists(deezerRef.external_id, { limit: 10 })
            ).slice(0, 8);
            const resolved = await Promise.all(
              related.map(async (entry) => {
                const found = await searchArtists(entry.name, { limit: 3 }).catch(() => ({
                  items: [],
                }));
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
            similar = resolved.flatMap((entry) => (entry ? [entry] : []));
          }
        } catch {
          similar = [];
        }

        let appearedOn: Record<string, unknown>[] = [];
        try {
          const { aurralDb } = await import("../../../fork/libraryGlue.ts");
          const lib = aurralDb();
          const ownArtist = lib
            .prepare(
              `SELECT id FROM library_artists
               WHERE identity_key = ? OR json_extract(metadata_json, '$.id') = ? OR mbid = ?
               ORDER BY id LIMIT 1`,
            )
            .get(`fork-artist:${forkId}`, forkId, artistRow?.mbid ?? "") as
            | { id: number }
            | undefined;
          const rows = lib
            .prepare(
              `SELECT DISTINCT album.id, album.title, album.release_group_mbid, album.mbid,
                      album.release_date, album.metadata_json,
                      owner.name AS album_artist, owner.mbid AS album_artist_mbid,
                      owner.id AS album_artist_id
               FROM library_albums AS album
               JOIN library_artists AS owner ON owner.id = album.artist_id
               JOIN library_album_tracks AS link ON link.album_id = album.id
               JOIN library_tracks AS track ON track.id = link.track_id
               WHERE album.artist_id != ?
                 AND (
                   track.artist_name LIKE ?
                   OR EXISTS (
                     SELECT 1 FROM library_album_credits AS credit
                     WHERE credit.album_id = album.id
                       AND credit.artist_mbid IN (
                         ?, (SELECT mbid FROM library_artists WHERE name = ? AND mbid IS NOT NULL)
                       )
                   )
                 )
               ORDER BY album.release_date DESC
               LIMIT 40`,
            )
            .all(
              ownArtist?.id ?? -1,
              `%${artistName}%`,
              artistRow?.mbid ?? "",
              artistName,
            ) as Record<string, unknown>[];
          appearedOn = rows.flatMap((entry) => {
            const id = String(entry.release_group_mbid || entry.mbid || "");
            if (!id) return [];
            let cover: string | null = null;
            try {
              const images: unknown = JSON.parse(String(entry.metadata_json || "{}"))?.images;
              const first = Array.isArray(images) ? images[0] : null;
              const url =
                first && typeof first === "object"
                  ? ((first as { url?: unknown }).url ?? (first as { image?: unknown }).image)
                  : null;
              if (typeof url === "string" && url) cover = buildImageProxyUrl(url);
            } catch {
              cover = null;
            }
            const ownerName = String(entry.album_artist || "Unknown Artist");
            const ownerId = String(entry.album_artist_mbid || entry.album_artist_id || "");
            return [
              {
                id,
                title: String(entry.title || "Untitled release"),
                "first-release-date": entry.release_date ? String(entry.release_date) : null,
                "primary-type": "Album",
                "secondary-types": [],
                rating: null,
                listenerCount: null,
                coverUrl: cover,
                "artist-credit": [{ name: ownerName, artist: { id: ownerId, name: ownerName } }],
                releases: [],
              },
            ];
          });
        } catch {
          appearedOn = [];
        }

        let overview = "";
        try {
          const { createProviderRegistry } = await import("../../../fork/metadata/index.ts");
          const bios = await createProviderRegistry().queryAll(
            "artistBio",
            (provider, ctx) => provider.getArtistBio?.(providerArtist, ctx) ?? Promise.resolve(null),
          );
          overview = bios.flatMap((outcome) =>
            outcome.ok && outcome.value ? [String(outcome.value)] : [],
          )[0] ?? "";
        } catch {
          overview = "";
        }

        const payload = {
          ...buildArtistBase(artistName, forkId),
          "sort-name": artistRow?.sort_name ? String(artistRow.sort_name) : artistName,
          disambiguation: "Source: external metadata provider (not in MusicBrainz)",
          type: "Artist",
          overview,
          tags: genres.map((g) => ({ name: g, count: 0 })),
          genres,
          images: imageUrl ? [{ type: "image", image: imageUrl, thumbnails: { small: imageUrl, large: imageUrl } }] : [],
          similar,
          topTracks,
          "release-groups": releaseGroups,
          "appears-on-release-groups": appearedOn,
          "appears-on-has-more": appearedOn.length > 24,
          "release-group-count": releaseGroups.length,
          "release-count": 0,
          "recording-count": 0,
          "has-archive": false,
          "fork-provider-only": true,
        };
        return c.json(payload, 200);
      }
      if (!UUID_REGEX.test(mbid)) {
        logger.warn("api", "Invalid MBID format", { mbid });
        return c.json(invalidMbid(mbid), 400);
      }
      const query = c.req.valid("query");
      const responseMode = query.mode || "full";
      const requestKey = buildArtistRequestKey({
        mbid,
        mode: responseMode,
        selectedReleaseTypes: query.releaseTypes ?? null,
        appearsOnLimit: query.appearsOnLimit ?? null,
      });

      const pending = pendingArtistRequests.get(requestKey);
      if (pending) {
        logger.info("api", "Request already in progress, waiting", { requestKey });
        return await resolvePendingArtistDetails(c, pending);
      }

      logger.info("api", "Fetching artist details", { mbid });
      const artist = await fetchAndDeduplicateArtistDetails(
        mbid,
        query,
        requestKey,
        c.req.raw.signal,
      );
      return c.json(artist, 200);
    } catch (error) {
      const failure = asAppError(error);
      logger.error("api", "Unexpected error in artist details route", { error: failure?.message });
      logger.error("api", "Error stack", { stack: failure?.stack });
      return c.json({ error: "Failed to fetch artist details", message: failure?.message }, 500);
    }
  });
