import { Hono, type Context } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { cacheFor, noCache } from "../../../middleware/cacheHeaders.ts";
import { requireStreamAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  fetchReleaseGroupCoverUrl,
  savedReleaseGroupCoverUrl,
} from "../../../services/releaseGroupCoverService.ts";
import { selectAlbumCover } from "../../../services/imageRanking.ts";
import { deezerPreviewSearchPath } from "../../../../lib/deezerPreview.ts";
import { enrichTracksWithDeezerPreviews } from "../../../services/apiClients/index.ts";
import {
  getArtistByMbid,
  getAlbumByMbid,
  getAlbumTracksByAlbumMbid,
  isMetadataNotFoundError,
} from "../../../services/providers/metadataProvider.ts";
import {
  getLinkedDeezerArtistId,
  toLegacyReleaseGroupSummary,
} from "../../../services/providers/metadataMappers.ts";
import { logger } from "../../../services/logger.ts";
import {
  albumEditions,
  chooseAlbumEdition,
  editionOf,
  libraryRelease,
} from "../../../services/releaseResolver.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { queryText } from "../utils.ts";

const coverQuery = v.object({
  refresh: v.optional(v.string()),
  artistName: queryText,
  albumTitle: queryText,
});

const coverImageQuery = v.object({ artist: queryText, title: queryText });

const editionQuery = v.object({ release: queryText, refresh: queryText });

const refreshQuery = v.object({ refresh: queryText });

const previewsQuery = v.object({
  artistMbid: queryText,
  deezerAlbumId: queryText,
  release: queryText,
});

const metadataUnavailable = <E extends AppEnv>(c: Context<E>, error: unknown) => {
  c.header("Cache-Control", "no-store");
  return c.json({ error: "Metadata unavailable", message: asAppError(error)?.message }, 502);
};

function resolveReleaseGroupCoverUrl(
  mbid: string,
  album: Awaited<ReturnType<typeof getAlbumByMbid>>,
) {
  return (
    savedReleaseGroupCoverUrl(mbid) || album.cover || selectAlbumCover(album.images)?.url || null
  );
}

const previewUrlForTrack = (
  artist: string,
  title: string,
  durationMs?: number | null,
  album?: {
    title?: string | null;
    artist?: string | null;
    position?: number | null;
    disc?: number | null;
  },
) => (artist && title ? deezerPreviewSearchPath(artist, title, durationMs, album) : null);

function formatReleaseGroupTrack(
  track: Awaited<ReturnType<typeof getAlbumTracksByAlbumMbid>>[number],
  albumArtist: string,
  albumTitle: string,
) {
  const id = track.recordingId || track.id;
  const position = track.trackPosition || track.trackNumber || 0;
  const discNumber = track.mediumNumber || 1;
  const previewArtist = track.credits?.[0]?.name.trim() || albumArtist;
  return {
    id,
    mbid: id,
    title: track.title,
    trackName: track.title,
    trackNumber: position,
    discNumber,
    discTitle: track.discTitle,
    position,
    releaseMbid: track.releaseMbid || null,
    length: track.durationMs || null,
    popular: Boolean(track.popular),
    preview_url: previewUrlForTrack(previewArtist, track.title, track.durationMs, {
      title: albumTitle,
      artist: albumArtist,
      position,
      disc: discNumber,
    }),
    ...(track.credits && { credits: track.credits }),
  };
}

async function resolvePreviewArtistInfo(
  requestedArtistMbid: string,
  album: Awaited<ReturnType<typeof getAlbumByMbid>>,
) {
  const primaryArtist = album.artists[0];
  const fallbackName = primaryArtist ? primaryArtist.name : "";
  const fallbackMbid = primaryArtist ? primaryArtist.id : "";
  const artistMbid = UUID_REGEX.test(requestedArtistMbid) ? requestedArtistMbid : fallbackMbid;
  if (!artistMbid) return { deezerArtistId: "", artistName: fallbackName };
  const override = dbOps.getArtistOverride(artistMbid);
  if (override?.deezerArtistId) {
    return { deezerArtistId: override.deezerArtistId, artistName: fallbackName };
  }
  const targetMbid = override?.musicbrainzId || artistMbid;
  const metadataArtist = await getArtistByMbid(targetMbid).catch(() => null);
  if (!metadataArtist) return { deezerArtistId: "", artistName: fallbackName };
  return {
    deezerArtistId: getLinkedDeezerArtistId(metadataArtist.links) || "",
    artistName: metadataArtist.name || fallbackName,
  };
}

type ReleaseLike =
  | Awaited<ReturnType<typeof getAlbumByMbid>>["releases"][number]
  | null
  | undefined;

type LabelCredit = { id: string | null; name: string; catalogNumber: string | null };

function dedupeLabelCredits(entries: LabelCredit[]) {
  const byId = new Map<string, LabelCredit>();
  for (const entry of entries) {
    const key = entry.id ?? `name:${entry.name.toLowerCase()}`;
    if (!byId.has(key)) byId.set(key, entry);
  }
  return [...byId.values()];
}

function extractReleaseLabels(release: ReleaseLike, albumLabels: LabelCredit[] = []) {
  if (!release) return dedupeLabelCredits(albumLabels);
  if (release.labels.length > 0) return dedupeLabelCredits(release.labels);
  if (release.label.length > 0) {
    const byName = new Map(albumLabels.map((entry) => [entry.name.toLowerCase(), entry]));
    return dedupeLabelCredits(
      release.label.map(
        (name) => byName.get(name.toLowerCase()) ?? { id: null, name, catalogNumber: null },
      ),
    );
  }
  return dedupeLabelCredits(albumLabels);
}

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/release-group/:mbid", cacheFor(3600), async (c) => {
    const mbid = c.req.param("mbid");
    try {
      if (mbid.startsWith("fork-album-")) {
        const { getForkDb } = await import("../../../fork/db/forkDb.ts");
        const db = getForkDb();
        const a = db.prepare(`SELECT a.*, ar.name as artist_name, ar.fork_id as artist_fork_id FROM fork_albums a JOIN fork_artists ar on ar.fork_id=a.artist_fork_id WHERE a.fork_id=?`).get(mbid) as any;
        if (!a) return c.json({ error: "Release not found" }, 404);
        let cover = a.cover_url ? String(a.cover_url) : null;
        if (cover && cover.includes('discogs.com')) {
          cover = cover.replace(/\/h:150\/w:150\//,'/h:600/w:600/').replace(/\/h:250\/w:250\//,'/h:600/w:600/');
        }
        const bad = !cover || (cover.includes('discogs.com') && /\/h:(150|250)\/w:(150|250)\//.test(String(a.cover_url||'')));
        if (bad) {
          try {
            const refs = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
            let dz = refs.find((r:any)=>r.provider_id==='deezer');
            const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
            let deezerAlbumId = dz?.external_id ? String(dz.external_id) : null;
            if (!deezerAlbumId) {
              const q = `artist:"${String(a.artist_name||'').replace(/"/g,'')}" album:"${String(a.title||'').replace(/"/g,'')}"`;
              const sr:any = await deezerSend(`/search/album`, { timeoutMs: 8000, query: { q, limit: 5 } });
              const candidates = Array.isArray(sr?.data) ? sr.data : [];
              const want = String(a.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'');
              const match = candidates.find((c:any)=> String(c?.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'')===want) || candidates[0];
              if (match?.id) { deezerAlbumId = String(match.id); try { db.prepare(`INSERT OR IGNORE INTO fork_source_refs (entity_kind, entity_fork_id, provider_id, external_id, url) VALUES ('album', ?, 'deezer', ?, ?)`).run(mbid, deezerAlbumId, `https://www.deezer.com/album/${deezerAlbumId}`); } catch {} }
              const cCover = match?.cover_xl || match?.cover_big || match?.cover_medium || null;
              if (cCover) cover = String(cCover);
            } else {
              const data:any = await deezerSend(`/album/${encodeURIComponent(deezerAlbumId)}`, { timeoutMs: 8000, query: {} });
              cover = String(data?.cover_xl || data?.cover_big || data?.cover_medium || cover || '') || cover;
            }
            if (cover && cover !== a.cover_url) { try { db.prepare(`UPDATE fork_albums SET cover_url=? WHERE fork_id=?`).run(cover, mbid); } catch {} }
          } catch {}
        }
        return c.json({
          id: mbid,
          mbid: a.mbid ? String(a.mbid) : mbid,
          "release-group-mbid": a.mbid ? String(a.mbid) : mbid,
          title: String(a.title || "Untitled Release"),
          "primary-type": String(a.primary_type || "Album"),
          "secondary-types": [],
          "first-release-date": a.release_date ? String(a.release_date) : null,
          "release-count": 0,
          "total-track-count": a.track_count ?? null,
          "artist-id": String(a.artist_fork_id),
          "artist-name": String(a.artist_name || "Unknown Artist"),
          artists: [{ id: String(a.artist_fork_id), name: String(a.artist_name || "Unknown Artist") }],
          genres: [],
          labels: [],
          overview: "",
          coverUrl: cover,
          images: cover ? [{ kind: "Cover", url: cover }] : [],
        }, 200);
      }
      if (!UUID_REGEX.test(mbid)) {
        return c.json({ error: "Invalid MBID format" }, 400);
      }

      const album = await getAlbumByMbid(mbid);
      const primaryArtist = Array.isArray(album.artists) ? album.artists[0] : null;
      const primaryRelease = chooseAlbumEdition(album, undefined);
      return c.json(
        {
          ...toLegacyReleaseGroupSummary(album, primaryArtist),
          genres: Array.isArray(album.genres) ? album.genres : [],
          labels: extractReleaseLabels(primaryRelease, album.labels),
          overview: album.overview || "",
          coverUrl: resolveReleaseGroupCoverUrl(mbid, album),
        },
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("releaseGroup", `Error in release-group details route for ${mbid}:`, {
        message: failure?.message,
      });
      if (isMetadataNotFoundError(error)) {
        return c.json({ error: "Release not found", message: failure?.message }, 404);
      }
      c.header("Expires", "0");
      return metadataUnavailable(c, error);
    }
  })
  .get("/release-group/:mbid/cover", validate("query", coverQuery), async (c) => {
    const mbid = c.req.param("mbid");
    const query = c.req.valid("query");
    const bypassCache = query.refresh === "true";
    try {
      if (mbid.startsWith("fork-album-")) {
        const { getForkDb } = await import("../../../fork/db/forkDb.ts");
        const { ensureForkAlbumDetails } = await import("../../../fork/metadata/resolveAlbum.ts");
        const forkDb = getForkDb();
        if (bypassCache) await ensureForkAlbumDetails(forkDb, mbid, { force: true }).catch(() => null);
        const a = forkDb.prepare("SELECT cover_url FROM fork_albums WHERE fork_id=?").get(mbid) as any;
        let cover = a?.cover_url ? String(a.cover_url) : null;
        if (cover && cover.includes('discogs.com')) cover = cover.replace(/\/h:150\/w:150\//,'/h:600/w:600/').replace(/\/h:250\/w:250\//,'/h:600/w:600/');
        return c.json({ images: cover ? [{ image: cover, front: true, types: ["Front"] }] : [], notFound: !cover, transientError: false }, 200);
      }
      if (!UUID_REGEX.test(mbid)) {
        return c.json({ error: "Invalid MBID format", images: [] }, 400);
      }
      const cover = await fetchReleaseGroupCoverUrl(mbid, {
        artistName: query.artistName,
        albumTitle: query.albumTitle,
        bypassCache,
      });
      if (cover.imageUrl) {
        c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=31536000, immutable");
        return c.json(
          {
            images: [
              {
                image: cover.imageUrl,
                front: true,
                types: cover.types.length ? cover.types : ["Front"],
              },
            ],
            notFound: false,
            transientError: false,
          },
          200,
        );
      }
      if (cover.notFound) {
        c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=3600");
        return c.json({ images: [], notFound: true, transientError: false }, 200);
      }
      c.header(
        "Cache-Control",
        bypassCache ? "no-store" : "public, max-age=60, stale-while-revalidate=300",
      );
      return c.json({ images: [], notFound: false, transientError: true }, 200);
    } catch (error) {
      logger.error("releaseGroup", `Error in release-group cover route for ${mbid}:`, {
        message: asAppError(error)?.message,
      });
      c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=60");
      return c.json({ images: [], notFound: false, transientError: true }, 200);
    }
  })
  .get(
    "/release-group/:mbid/cover/image",
    requireStreamAuth,
    validate("query", coverImageQuery),
    async (c) => {
      const mbid = c.req.param("mbid");
      if (mbid.startsWith("fork-album-")) {
        const { getForkDb } = await import("../../../fork/db/forkDb.ts");
        const a = getForkDb().prepare("SELECT cover_url FROM fork_albums WHERE fork_id=?").get(mbid) as any;
        let cover = a?.cover_url ? String(a.cover_url) : null;
        if (cover && cover.includes('discogs.com')) cover = cover.replace(/\/h:150\/w:150\//,'/h:600/w:600/').replace(/\/h:250\/w:250\//,'/h:600/w:600/');
        if (!cover) return c.json({ error: "Cover not found" }, 404);
        c.header("Cache-Control", "private, max-age=86400");
        return c.redirect(cover, 302);
      }
      if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
      const { artist, title } = c.req.valid("query");
      const cover = await fetchReleaseGroupCoverUrl(mbid, {
        artistName: artist,
        albumTitle: title,
        listedWithoutCover: Boolean(title),
      }).catch(() => null);
      if (!cover?.imageUrl) {
        c.header("Cache-Control", cover?.notFound ? "private, max-age=3600" : "no-store");
        return c.json({ error: "Cover not found" }, 404);
      }
      c.header("Cache-Control", "private, max-age=86400");
      return c.redirect(cover.imageUrl, 302);
    },
  )
  .get("/release-group/:mbid/editions", noCache, validate("query", refreshQuery), async (c) => {
    const mbid = c.req.param("mbid");
    const force = c.req.valid("query").refresh === "true";
    if (mbid.startsWith("fork-album-")) {
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const { ensureForkAlbumDetails, readSelectedEdition } = await import(
        "../../../fork/metadata/resolveAlbum.ts"
      );
      const db = getForkDb();
      const details = await ensureForkAlbumDetails(db, mbid, { force });
      if (!details?.album) return c.json({ editions: [], library: null }, 200);
      const selected = readSelectedEdition(db, mbid);
      const expanded = (name: string) => (/deluxe|expanded|bonus|anniversary|special/i.test(name) ? 1 : 0);
      const options = details.editions
        .map((edition) => ({
          id: String(edition.id || mbid),
          name: String(edition.name || details.album?.title || "Standard"),
          date: edition.date ? String(edition.date) : null,
          trackCount: Number(edition.trackCount || 0) || 0,
          labels: [],
        }))
        .sort((left, right) => expanded(right.name) - expanded(left.name));
      if (!options.some((edition) => edition.id === mbid)) {
        options.unshift({
          id: mbid,
          name: String(details.album.title || "Standard"),
          date: null,
          trackCount: details.tracks.length,
          labels: [],
        });
      }
      return c.json({ editions: options, library: selected?.id ?? mbid }, 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    try {
      const group = await getAlbumByMbid(mbid, { withFallbackReleases: true, forceRefresh: force });
      const current = libraryRelease(group);
      const editions = albumEditions(group, current);
      const releaseById = new Map(group.releases.map((release) => [release.id, release]));
      const libraryId = editionOf(editions, current)?.id ?? null;
      return c.json(
        {
          editions: editions.map(({ id, name, date, trackCount }) => ({
            id,
            name,
            date,
            trackCount,
            labels: extractReleaseLabels(
              id === libraryId && current ? current : releaseById.get(id),
              group.labels,
            ),
          })),
          library: libraryId,
        },
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      if (isMetadataNotFoundError(error)) {
        return c.json({ error: "Release not found", message: failure?.message }, 404);
      }
      logger.info("releaseGroup", "Album editions unavailable", {
        mbid,
        message: failure?.message,
      });
      return metadataUnavailable(c, error);
    }
  })
  .get("/release-group/:mbid/tracks", noCache, validate("query", editionQuery), async (c) => {
    const mbid = c.req.param("mbid");
    const force = c.req.valid("query").refresh === "true";
    if (mbid.startsWith("fork-album-")) {
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const { ensureForkAlbumDetails, readSelectedEdition } = await import(
        "../../../fork/metadata/resolveAlbum.ts"
      );
      const db = getForkDb();
      // Every enabled metadata provider gets a say; the result is cached in fork.db.
      const details = await ensureForkAlbumDetails(db, mbid, { force });
      if (!details) return c.json({ error: "Album not found" }, 404);
      const { album } = details;
      // A previewed or pinned edition limits the merged (deluxe-by-default) list.
      const requestedEdition = String(c.req.valid("query").release || "").trim();
      const editionId =
        requestedEdition && requestedEdition !== mbid
          ? requestedEdition
          : readSelectedEdition(db, mbid)?.id;
      let tracks = details.tracks;
      if (editionId) {
        const count = Number(details.editions.find((e) => e.id === editionId)?.trackCount || 0);
        if (count > 0 && tracks.length > count) tracks = tracks.slice(0, count);
      }
      return c.json(tracks.map((t, i) => ({
        id: String(t.forkId || `${mbid}-${i+1}`),
        title: String(t.title || "Unknown Track"),
        trackName: String(t.title || "Unknown Track"),
        trackNumber: t.trackNumber ?? (i+1),
        discNumber: t.discNumber ?? 1,
        length: t.durationMs ?? null,
        durationMs: t.durationMs ?? null,
        artistName: String(album?.artistName || t.artistName || ""),
        albumTitle: String(album?.title || ""),
        recordingMbid: null,
        preview_url: t.previewUrl ?? null,
      })), 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    const { release } = c.req.valid("query");
    try {
      const [album, tracks] = await Promise.all([
        getAlbumByMbid(mbid, { withFallbackReleases: true, forceRefresh: force }).catch(() => null),
        getAlbumTracksByAlbumMbid(mbid, {
          chooseRelease: (group) => chooseAlbumEdition(group, release),
        }),
      ]);
      const albumArtist = album?.artists[0]?.name.trim() || "";
      const albumTitle = album?.title.trim() || "";
      return c.json(
        tracks.map((track) => formatReleaseGroupTrack(track, albumArtist, albumTitle)),
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("releaseGroup", "Error fetching release group tracks:", {
        message: failure?.message,
      });
      return c.json({ error: "Failed to fetch tracks", message: failure?.message }, 500);
    }
  })
  .get("/release-group/:mbid/previews", noCache, validate("query", previewsQuery), async (c) => {
    const mbid = c.req.param("mbid");
    if (mbid.startsWith("fork-album-")) {
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const db = getForkDb();
      const ref = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
      const dz = ref.find((r:any)=>r.provider_id==='deezer');
      const previews: Record<string, { preview_url: string; previewProvider?: string; previewTrackId?: string }> = {};
      if (dz?.external_id) {
        try {
          const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
          const data:any = await deezerSend(`/album/${encodeURIComponent(String(dz.external_id))}`, { timeoutMs: 8000, query: {} });
          const items = Array.isArray(data?.tracks?.data) ? data.tracks.data : [];
          items.forEach((it: any, idx: number) => {
            const key = String(it?.isrc || it?.id || it?.title || "");
            const preview = it?.preview ? String(it.preview) : null;
            if (preview) previews[key] = { preview_url: preview, previewProvider: "deezer", previewTrackId: it?.id ? String(it.id) : undefined };
            // also expose index-based key
            if (preview) previews[`idx:${idx}`] = { preview_url: preview, previewProvider: "deezer", previewTrackId: it?.id ? String(it.id) : undefined };
          });
          // also map by stored fork track ids
          const stored = db.prepare(`SELECT fork_id, isrc, title, track_number FROM fork_tracks WHERE album_fork_id=?`).all(mbid) as any[];
          for (let i = 0; i < stored.length; i++) {
            const t: any = stored[i];
            const match = items.find((it:any) => (t.isrc && it?.isrc === t.isrc) || (it?.track_position != null && Number(it.track_position) === Number(t.track_number))) || items[i] || items[(Number(t.track_number) || (i+1)) - 1];
            const preview = match?.preview ? String(match.preview) : null;
            if (preview) previews[String(t.fork_id)] = { preview_url: preview, previewProvider: "deezer", previewTrackId: match?.id ? String(match.id) : undefined };
          }
        } catch {}
      }
      return c.json({ previews, deezerArtistId: null, provider: dz ? "deezer" : null, matchedTrackCount: Object.keys(previews).length, totalTrackCount: 0, cover: null, links: {} }, 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    const query = c.req.valid("query");
    const previews: Record<
      string,
      { preview_url: string; previewProvider?: string; previewTrackId?: string }
    > = {};
    try {
      const [album, tracks] = await Promise.all([
        getAlbumByMbid(mbid),
        getAlbumTracksByAlbumMbid(mbid, {
          chooseRelease: (group) => chooseAlbumEdition(group, query.release),
        }),
      ]);
      const { deezerArtistId, artistName } = await resolvePreviewArtistInfo(
        query.artistMbid,
        album,
      );
      const releaseSegment = query.release ? `${query.release}:` : "";
      const artistKey = query.deezerAlbumId || deezerArtistId || artistName;
      const previewed = await enrichTracksWithDeezerPreviews(tracks, {
        artistName,
        deezerArtistId,
        deezerAlbumId: query.deezerAlbumId,
        albumTitle: album.title,
        releaseType: album.type,
        releaseDate: album.releaseDate || "",
        cacheKey: `release-group:${mbid}:${releaseSegment}${artistKey}`,
      });
      for (const track of previewed) {
        if (!track.preview_url) continue;
        previews[track.recordingId || track.id] = {
          preview_url: track.preview_url,
          previewProvider: track.previewProvider,
          previewTrackId: track.previewTrackId,
        };
      }
    } catch (error) {
      logger.info("releaseGroup", "Release previews unavailable", {
        mbid,
        message: asAppError(error)?.message,
      });
    }
    return c.json({ previews }, 200);
  });
