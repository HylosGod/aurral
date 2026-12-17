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

const editionQuery = v.object({ release: queryText });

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
        const cover = a.cover_url ? String(a.cover_url) : null;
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
        const a = getForkDb().prepare("SELECT cover_url FROM fork_albums WHERE fork_id=?").get(mbid) as any;
        const cover = a?.cover_url ? String(a.cover_url) : null;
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
        const cover = a?.cover_url ? String(a.cover_url) : null;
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
  .get("/release-group/:mbid/editions", noCache, async (c) => {
    const mbid = c.req.param("mbid");
    if (mbid.startsWith("fork-album-")) {
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const db = getForkDb();
      const a = db.prepare(`SELECT * FROM fork_albums WHERE fork_id=?`).get(mbid) as any;
      if (!a) return c.json({ editions: [], library: null }, 200);
      return c.json({ editions: [{ id: mbid, name: "Standard", date: a.release_date ? String(a.release_date) : null, trackCount: a.track_count ?? 0, labels: [] }], library: null }, 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    try {
      const group = await getAlbumByMbid(mbid, { withFallbackReleases: true });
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
    if (mbid.startsWith("fork-album-")) {
      const { getForkDb } = await import("../../../fork/db/forkDb.ts");
      const { saveAlbumTracks } = await import("../../../fork/metadata/fallbackCache.ts");
      const db = getForkDb();
      let tracks = db.prepare(`SELECT * FROM fork_tracks WHERE album_fork_id=? ORDER BY track_number, title`).all(mbid) as any[];
      if (tracks.length === 0) {
        // lazy fetch from provider source (Deezer supported)
        const ref = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
        const dz = ref.find((r:any)=>r.provider_id==='deezer');
        if (dz?.external_id) {
          try {
            const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
            const data:any = await deezerSend(`/album/${encodeURIComponent(String(dz.external_id))}`, { timeoutMs: 8000, query: {} });
            const items = Array.isArray(data?.tracks?.data) ? data.tracks.data : [];
            if (items.length > 0) {
              const mapped = items.map((it:any, idx:number) => ({
                title: String(it?.title ?? "Unknown Track"),
                artistName: String(it?.artist?.name ?? ""),
                albumTitle: String(data?.title ?? ""),
                trackNumber: typeof it?.track_position === 'number' ? it.track_position : (idx+1),
                durationMs: typeof it?.duration === 'number' ? it.duration * 1000 : null,
                isrc: it?.isrc ? String(it.isrc) : null,
                explicit: it?.explicit_lyrics === true ? true : (it?.explicit_content_lyrics === 0 ? false : (it?.explicit_content_lyrics === 1 ? true : null)),
                sources: [{ providerId: 'deezer', externalId: String(it?.id ?? ''), url: it?.id ? `https://www.deezer.com/track/${it.id}` : null }],
              }));
              saveAlbumTracks(db, mbid, mapped);
              tracks = db.prepare(`SELECT * FROM fork_tracks WHERE album_fork_id=? ORDER BY track_number, title`).all(mbid) as any[];
            }
          } catch {}
        }
      }
      const a = db.prepare(`SELECT a.title as album_title, ar.name as artist_name FROM fork_albums a join fork_artists ar on ar.fork_id=a.artist_fork_id WHERE a.fork_id=?`).get(mbid) as any;
      return c.json(tracks.map((t:any, i:number) => ({
        id: String(t.fork_id || `${mbid}-${i+1}`),
        title: String(t.title || "Unknown Track"),
        trackNumber: t.track_number ?? (i+1),
        discNumber: 1,
        durationMs: t.duration_ms ?? null,
        artistName: String(a?.artist_name || ""),
        albumTitle: String(a?.album_title || ""),
        recordingMbid: null,
      })), 200);
    }
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    const { release } = c.req.valid("query");
    try {
      const [album, tracks] = await Promise.all([
        getAlbumByMbid(mbid, { withFallbackReleases: true }).catch(() => null),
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
          for (const it of items) {
            const key = String(it?.isrc || it?.id || it?.title || "");
            const preview = it?.preview ? String(it.preview) : null;
            if (preview) previews[key] = { preview_url: preview, previewProvider: "deezer", previewTrackId: it?.id ? String(it.id) : undefined };
          }
          // also map by stored fork track ids
          const stored = db.prepare(`SELECT fork_id, isrc, title, track_number FROM fork_tracks WHERE album_fork_id=?`).all(mbid) as any[];
          for (const t of stored) {
            const match = items.find((it:any) => (t.isrc && it?.isrc === t.isrc) || (Number(it?.track_position) === Number(t.track_number)));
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
