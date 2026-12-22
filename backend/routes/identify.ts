// Listen-and-identify: a short audio clip is recognized with the open-source
// Shazam client, then matched against the library. Keys and the recognizer
// live on the server; the clip is temporary.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import type { AppEnv, RequestUser } from "../middleware/requestUser.ts";
import { requireAuth } from "../middleware/guards.ts";
import { logger } from "../services/logger.ts";
import { getNormalizedText } from "../services/providers/metadataRanking.ts";
import { recognizeWithShazam, type ShazamMatch } from "../services/shazamRecognition.ts";
import { searchLibrary } from "../services/unifiedSearchService.ts";

const MAX_CLIP_BYTES = 25 * 1024 * 1024;

const run = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    execFile(command, args, { timeout: 60_000 }, (error) => (error ? reject(error) : resolve()));
  });

type LibraryAlbumResult = ReturnType<typeof searchLibrary>["albums"][number];
type LibraryTrackResult = ReturnType<typeof searchLibrary>["tracks"][number];

function albumForOwned(
  owned: LibraryTrackResult | null,
  albums: LibraryAlbumResult[],
): LibraryAlbumResult | null {
  if (!owned?.libraryAlbumId) return null;
  return albums.find((album) => String(album.libraryId) === String(owned.libraryAlbumId)) ?? null;
}

const displayText = (...values: (string | null | undefined)[]) =>
  values.find((value) => Boolean(value)) ?? null;

/** Shazam titles carry "(feat. ...)" and "[feat. ...]" the library title lacks. */
const coreTitle = (value: string) =>
  value
    .replace(/\s*[[(][^)\]]*[)\]]/g, " ")
    .replace(/\b(?:feat|featuring|ft)\.?\s+.*$/i, " ")
    .replace(/\s+/g, " ")
    .trim();

function scoreLibraryTrack(track: LibraryTrackResult, title: string, artist: string) {
  const candidateTitle = getNormalizedText(track.title);
  const candidateArtist = getNormalizedText(track.artistName);
  let titleScore = 0;
  if (candidateTitle === title) titleScore = 3;
  else if (candidateTitle.includes(title) || title.includes(candidateTitle)) titleScore = 2;
  let artistScore = 0;
  if (candidateArtist === artist) artistScore = 2;
  else if (candidateArtist.includes(artist) || artist.includes(candidateArtist)) artistScore = 1;
  return titleScore + artistScore;
}

function ownedTrack(results: ReturnType<typeof searchLibrary>, match: ShazamMatch) {
  const title = getNormalizedText(coreTitle(match.title));
  const artist = getNormalizedText(match.artistName);
  const [best] = results.tracks
    .filter((track) => track.inLibrary)
    .map((track) => ({ track, score: scoreLibraryTrack(track, title, artist) }))
    .sort((left, right) => right.score - left.score);
  return best && best.score >= 3 ? best.track : null;
}

function libraryMatch(owned: LibraryTrackResult | null, album: LibraryAlbumResult | null) {
  if (!owned) return null;
  return {
    trackId: owned.libraryTrackId ?? null,
    albumId: owned.libraryAlbumId,
    albumTitle: owned.albumTitle ?? album?.title ?? null,
    artistId: owned.libraryArtistId ?? null,
    artistName: owned.artistName,
    artistMbid: owned.artistMbid ?? null,
  };
}

function toIdentifyMatch(match: ShazamMatch, user: RequestUser) {
  const query = [coreTitle(match.title), match.artistName].filter(Boolean).join(" ");
  const results = searchLibrary(query, { limit: 8, user });
  const owned = ownedTrack(results, match);
  const album = albumForOwned(owned, results.albums);
  return {
    score: match.score ?? 1,
    title: match.title,
    artistName: match.artistName,
    albumTitle: displayText(match.albumTitle, owned?.albumTitle, album?.title),
    artworkUrl: displayText(match.artworkUrl, owned?.coverUrl, album?.coverUrl),
    shazamUrl: match.shazamUrl,
    library: libraryMatch(owned, album),
  };
}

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

      const recognized = await recognizeWithShazam(wav);
      if ("error" in recognized) {
        return c.json(
          { error: "The recognition service could not answer", message: recognized.error },
          502,
        );
      }

      const matches = recognized.matches.map((match) => toIdentifyMatch(match, c.var.user));
      return c.json({ matches }, 200);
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
