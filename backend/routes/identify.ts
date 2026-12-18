// Listen-and-identify: a short audio clip is fingerprinted and matched through
// the fork's metadata providers (AcoustID), then looked up in the library.
// Providers and their keys are user settings - never hardcoded here.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { db } from "../config/db-sqlite.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { requireAuth } from "../middleware/guards.ts";
import { logger } from "../services/logger.ts";

const MAX_CLIP_BYTES = 25 * 1024 * 1024;

const run = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    execFile(command, args, { timeout: 60_000 }, (error) => (error ? reject(error) : resolve()));
  });

const libraryTrackByRecording = db.prepare<
  [string],
  {
    track_id: number;
    track_title: string;
    album_id: number | null;
    album_title: string | null;
    release_group_mbid: string | null;
    artist_id: number | null;
    artist_name: string | null;
    artist_mbid: string | null;
  }
>(
  `SELECT track.id AS track_id, track.title AS track_title,
          album.id AS album_id, album.title AS album_title,
          album.release_group_mbid AS release_group_mbid,
          artist.id AS artist_id, artist.name AS artist_name, artist.mbid AS artist_mbid
   FROM library_tracks AS track
   LEFT JOIN library_album_tracks AS link ON link.track_id = track.id
   LEFT JOIN library_albums AS album ON album.id = link.album_id
   LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE track.mbid = ?
   ORDER BY track.id LIMIT 1`,
);

export default new Hono<AppEnv>()
  .basePath("/identify")
  .post("/", requireAuth, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.parseBody();
    } catch {
      return c.json({ error: "Send the clip as multipart form data (field: audio)" }, 400);
    }
    const file = body.audio;
    if (!(file instanceof File)) return c.json({ error: "audio file is required" }, 400);
    if (file.size === 0) return c.json({ error: "audio file is empty" }, 400);
    if (file.size > MAX_CLIP_BYTES) return c.json({ error: "audio clip is too large" }, 413);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-identify-"));
    try {
      const uploaded = path.join(dir, "upload");
      await fs.writeFile(uploaded, Buffer.from(await file.arrayBuffer()));
      // Any container the browser records: ffmpeg turns it into mono PCM WAV.
      const wav = path.join(dir, "clip.wav");
      await run("ffmpeg", [
        "-y",
        "-loglevel",
        "error",
        "-i",
        uploaded,
        "-ac",
        "1",
        "-ar",
        "44100",
        "-f",
        "wav",
        wav,
      ]);

      const { forkRegistry } = await import("../fork/service.ts");
      const registry = forkRegistry();
      const provider = registry.get("acoustid");
      if (!provider?.fingerprint) {
        return c.json({ error: "No audio recognition provider is available" }, 503);
      }
      const settings = registry.settingsFor(provider);
      if (!settings.enabled) {
        return c.json(
          { error: "Audio recognition is disabled on this server", code: "provider_disabled" },
          503,
        );
      }
      let matches: Awaited<ReturnType<typeof provider.fingerprint>>;
      try {
        matches = await provider.fingerprint(wav, { settings });
      } catch (error) {
        logger.info("identify", "Audio recognition failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        return c.json(
          {
            error: "The recognition service could not answer",
            message: error instanceof Error ? error.message : String(error),
          },
          502,
        );
      }
      const results = matches.slice(0, 8).map((match) => {
        const recordingMbid = match.recordingMbid ?? null;
        const owned = recordingMbid ? libraryTrackByRecording.get(recordingMbid) : undefined;
        return {
          score: match.score,
          recordingMbid,
          title: match.track?.title ?? "",
          artistName: match.track?.artistName ?? "",
          albumTitle: match.track?.albumTitle ?? null,
          library: owned
            ? {
                trackId: owned.track_id,
                albumId: owned.album_id,
                albumTitle: owned.album_title,
                releaseGroupMbid: owned.release_group_mbid,
                artistId: owned.artist_id,
                artistName: owned.artist_name,
                artistMbid: owned.artist_mbid,
              }
            : null,
        };
      });
      return c.json({ matches: results }, 200);
    } catch (error) {
      logger.warn("identify", "Could not process the audio clip", {
        message: error instanceof Error ? error.message : String(error),
      });
      return c.json(
        {
          error: "Could not process the audio clip",
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
