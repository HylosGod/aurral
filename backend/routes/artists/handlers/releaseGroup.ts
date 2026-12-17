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
        const a = getForkDb().prepare("SELECT cover_url FROM fork_albums WHERE fork_id=?").get(mbid) as any;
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
        // lazy fetch from provider source (Deezer supported; fall back to Deezer search)
        const ref = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
        let dz = ref.find((r:any)=>r.provider_id==='deezer');
        const albumRow = db.prepare(`SELECT a.title as album_title, a.cover_url, ar.name as artist_name FROM fork_albums a join fork_artists ar on ar.fork_id=a.artist_fork_id WHERE a.fork_id=?`).get(mbid) as any;
        try {
          const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
          let deezerAlbumId = dz?.external_id ? String(dz.external_id) : null;
          if (!deezerAlbumId && albumRow?.artist_name && albumRow?.album_title) {
            const q = `artist:"${String(albumRow.artist_name).replace(/"/g,'')}" album:"${String(albumRow.album_title).replace(/"/g,'')}"`;
            const sr:any = await deezerSend(`/search/album`, { timeoutMs: 8000, query: { q, limit: 5 } });
            const candidates = Array.isArray(sr?.data) ? sr.data : [];
            const want = String(albumRow.album_title).toLowerCase().replace(/[^a-z0-9]+/g,'');
            const match = candidates.find((c:any)=> String(c?.title||'').toLowerCase().replace(/[^a-z0-9]+/g,'')===want) || candidates[0];
            if (match?.id) {
              deezerAlbumId = String(match.id);
              try { db.prepare(`INSERT OR IGNORE INTO fork_source_refs (entity_kind, entity_fork_id, provider_id, external_id, url) VALUES ('album', ?, 'deezer', ?, ?)`).run(mbid, deezerAlbumId, `https://www.deezer.com/album/${deezerAlbumId}`); } catch {}
              const cover = match?.cover_xl || match?.cover_big || match?.cover_medium || null;
              if (cover && (!albumRow.cover_url || String(albumRow.cover_url).includes('disco') || String(albumRow.cover_url).includes('/150/'))) {
                try { db.prepare(`UPDATE fork_albums SET cover_url = COALESCE(?, cover_url) WHERE fork_id=?`).run(String(cover), mbid); } catch {}
              }
            }
          }
          if (deezerAlbumId) {
            const data:any = await deezerSend(`/album/${encodeURIComponent(String(deezerAlbumId))}`, { timeoutMs: 8000, query: {} });
            const items = Array.isArray(data?.tracks?.data) ? data.tracks.data : [];
            const cover = data?.cover_xl || data?.cover_big || data?.cover_medium || null;
            if (cover) { try { db.prepare(`UPDATE fork_albums SET cover_url = ? WHERE fork_id=? AND (cover_url IS NULL OR cover_url LIKE '%discogs%' OR cover_url LIKE '%/150/%')`).run(String(cover), mbid); } catch {} }
            if (items.length > 0) {
              const mapped = items.map((it:any, idx:number) => ({
                title: String(it?.title ?? "Unknown Track"),
                artistName: String(it?.artist?.name ?? ""),
                albumTitle: String(data?.title ?? albumRow?.album_title ?? ""),
                trackNumber: typeof it?.track_position === 'number' ? it.track_position : (idx+1),
                durationMs: typeof it?.duration === 'number' ? it.duration * 1000 : null,
                isrc: it?.isrc ? String(it.isrc) : null,
                explicit: it?.explicit_lyrics === true ? true : (it?.explicit_content_lyrics === 0 ? false : (it?.explicit_content_lyrics === 1 ? true : null)),
                sources: [{ providerId: 'deezer', externalId: String(it?.id ?? ''), url: it?.id ? `https://www.deezer.com/track/${it.id}` : null }],
              }));
              saveAlbumTracks(db, mbid, mapped);
              tracks = db.prepare(`SELECT * FROM fork_tracks WHERE album_fork_id=? ORDER BY track_number, title`).all(mbid) as any[];
            }
          }
        } catch {}
      }
      const a = db.prepare(`SELECT a.title as album_title, ar.name as artist_name FROM fork_albums a join fork_artists ar on ar.fork_id=a.artist_fork_id WHERE a.fork_id=?`).get(mbid) as any;
      // Discogs fallback for Discogs-only albums (no Deezer match)
      if (tracks.length === 0) {
        try {
          const refs = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
          const disc = refs.find((r: any) => r.provider_id === "discogs");
          const ext = disc?.external_id ? String(disc.external_id) : "";
          const m = ext.match(/^(master|release):(\d+)$/);
          if (m) {
            const { providerSettingsStore } = await import("../../../fork/db/providerSettings.ts");
            const cfg = providerSettingsStore().readDecrypted("discogs") as any;
            const token = cfg?.token ? String(cfg.token) : "";
            const headers: Record<string, string> = { "User-Agent": "AurralFork/1.0", "Accept": "application/json" };
            if (token) headers["Authorization"] = `Discogs token=${token}`;
            const url = m[1] === "master" ? `https://api.discogs.com/masters/${m[2]}` : `https://api.discogs.com/releases/${m[2]}`;
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) } as any);
            if (res.ok) {
              const data: any = await res.json();
              const tracklist = Array.isArray(data?.tracklist) ? data.tracklist : [];
              const flat = tracklist.filter((t: any) => String(t?.type_ || "track") === "track" && t?.title);
              const insT = db.prepare(`INSERT OR IGNORE INTO fork_tracks (fork_id, album_fork_id, title, track_number, disc_number, duration_ms, isrc) VALUES (?,?,?,?,?,?,?)`);
              let pos = 0;
              for (const t of flat) {
                pos += 1;
                const durStr = String(t?.duration || "").trim();
                let durMs: number | null = null;
                const dm = durStr.match(/^([0-9]+):([0-9]{2})$/);
                if (dm) durMs = (Number(dm[1]) * 60 + Number(dm[2])) * 1000;
                const trackNo = t?.position ? (parseInt(String(t.position).replace(/[^0-9]/g, ""), 10) || pos) : pos;
                const forkTrackId = `fork-track-${Buffer.from(`discogs:${m[1]}:${m[2]}:${pos}:${t.title}`).toString("hex").slice(0,16)}`;
                insT.run(forkTrackId, mbid, String(t.title || "Unknown"), trackNo, 1, durMs, null);
              }
              const cover = (Array.isArray(data?.images) && data.images[0]?.uri) ? String(data.images[0].uri) : null;
              if (cover || flat.length) db.prepare(`UPDATE fork_albums SET cover_url=COALESCE(?, cover_url), track_count=CASE WHEN ? > 0 THEN ? ELSE track_count END, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE fork_id=?`).run(cover, flat.length, flat.length, mbid);
              tracks = db.prepare(`SELECT fork_id, title, track_number, disc_number, duration_ms, isrc FROM fork_tracks WHERE album_fork_id=? ORDER BY disc_number, track_number, rowid`).all(mbid) as any[];
            }
          }
        } catch {}
      }
      // attach Deezer previews so the web UI can play 30s snippets
      let previewByKey = new Map<string, string>();
      try {
        const refs = db.prepare(`SELECT provider_id, external_id FROM fork_source_refs WHERE entity_kind='album' AND entity_fork_id=? ORDER BY provider_id`).all(mbid) as any[];
        const dz = refs.find((r:any)=>r.provider_id==='deezer');
        if (dz?.external_id) {
          const { deezerSend } = await import("../../../services/apiClients/deezer.ts");
          const data:any = await deezerSend(`/album/${encodeURIComponent(String(dz.external_id))}`, { timeoutMs: 8000, query: {} });
          const items = Array.isArray(data?.tracks?.data) ? data.tracks.data : [];
          items.forEach((it: any, idx: number) => {
            const p = it?.preview ? String(it.preview) : null;
            if (!p) return;
            if (it?.isrc) previewByKey.set(`isrc:${String(it.isrc)}`, p);
            if (it?.id) previewByKey.set(`id:${String(it.id)}`, p);
            const pos = it?.track_position != null ? Number(it.track_position) : (idx + 1);
            previewByKey.set(`pos:${pos}`, p);
            previewByKey.set(`idx:${idx}`, p);
          });
        }
      } catch {}
      return c.json(tracks.map((t:any, i:number) => {
        const pos = t.track_number ?? (i+1);
        const preview = (t.isrc && previewByKey.get(`isrc:${t.isrc}`)) || previewByKey.get(`pos:${pos}`) || previewByKey.get(`idx:${i}`) || null;
        return {
          id: String(t.fork_id || `${mbid}-${i+1}`),
          title: String(t.title || "Unknown Track"),
          trackName: String(t.title || "Unknown Track"),
          trackNumber: pos,
          discNumber: 1,
          length: t.duration_ms ?? null,
          durationMs: t.duration_ms ?? null,
          artistName: String(a?.artist_name || ""),
          albumTitle: String(a?.album_title || ""),
          recordingMbid: null,
          preview_url: preview,
        };
      }), 200);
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
