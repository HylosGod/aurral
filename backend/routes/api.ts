import { randomUUID } from "node:crypto";
import { Hono, type ErrorHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../middleware/requestUser.ts";
import { apiEtag } from "../middleware/apiEtag.ts";
import { logger, withLogContext } from "../services/logger.ts";
import artists from "./artists/index.ts";
import auth from "./auth.ts";
import backup from "./backup.ts";
import connect from "./connect.ts";
import deezer from "./deezer.ts";
import discovery from "./discovery/index.ts";
import filesystem from "./filesystem.ts";
import health from "./health.ts";
import identify from "./identify.ts";
import imageProxy from "./imageProxy.ts";
import inbox from "./inbox.ts";
import labels from "./labels.ts";
import library from "./library/index.ts";
import libraryStreams from "./library/streams.ts";
import lidarrFeed from "./lidarrFeed.ts";
import logs from "./logs.ts";
import lounge from "./lounge.ts";
import mcp from "./mcp.ts";
import news from "./news.ts";
import onboarding from "./onboarding.ts";
import lyrics from "./lyrics.ts";
import playEvents from "./playEvents.ts";
import playQueue from "./playQueue.ts";
import plex from "./plex.ts";
import plugins from "./plugins.ts";
import playlistArtwork from "./playlists/handlers/artwork.ts";
import flows from "./playlists/handlers/flows.ts";
import playlistImports from "./playlists/handlers/imports.ts";
import playlistJobs from "./playlists/handlers/jobs.ts";
import staticPlaylists from "./playlists/handlers/staticPlaylists.ts";
import playlistStreams from "./playlists/handlers/stream.ts";
import playlistWorker from "./playlists/handlers/worker.ts";
import requests from "./requests.ts";
import scrobbling from "./scrobbling.ts";
import historyServers from "./historyServers.ts";
import search from "./search.ts";
import settings from "./settings/index.ts";
import hubLink from "./hubLink.ts";
import friendLibraries from "./friendLibraries.ts";
import people from "./people.ts";
import shareLinks from "./shareLinks.ts";
import starPrompt from "./starPrompt.ts";
import settingsDownloadClients from "./settings/downloadClients.ts";
import updates from "./updates.ts";
import users from "./users.ts";
import visualizer from "./visualizer.ts";
import wrapped from "./wrapped.ts";
// Fork wiring point (docs/FORK.md): metadata providers + Beets outside index settings API.
import forkMetadataProviders from "../fork/routes/metadataProviders.ts";

const jsonBodyLimit = bodyLimit({
  maxSize: 5 * 1024 ** 2,
  onError: (c) =>
    c.json({ error: "Payload too large", message: "Request body exceeds limit (5mb)" }, 413),
});

export const api = new Hono<AppEnv>()
  // Every API response carries an ID the client can quote in a bug report.
  // Incoming IDs are kept when they are sane so a client retry stays linked.
  .use(async (c, next) => {
    const incoming = c.req.header("x-request-id")?.trim() ?? "";
    const requestId = /^[A-Za-z0-9._:-]{8,100}$/.test(incoming) ? incoming : randomUUID();
    c.header("X-Request-Id", requestId);
    await withLogContext({ req: requestId }, next);
  })
  .use(apiEtag)
  .use((c, next) =>
    c.req.header("content-type")?.includes("json") ? jsonBodyLimit(c, next) : next(),
  )
  .route("/", inbox)
  .route("/", libraryStreams)
  .route("/", library)
  .route("/", requests)
  .route("/", playlistStreams)
  .route("/", playlistArtwork)
  .route("/", flows)
  .route("/", staticPlaylists)
  .route("/", playlistImports)
  .route("/", playlistJobs)
  .route("/", playlistWorker)
  .route("/", artists)
  .route("/", identify)
  .route("/", labels)
  .route("/", search)
  .route("/", imageProxy)
  .route("/", deezer)
  .route("/", settings)
  .route("/", settingsDownloadClients)
  .route("/", updates)
  .route("/", backup)
  .route("/", connect)
  .route("/", auth)
  .route("/", users)
  .route("/", onboarding)
  .route("/", health)
  .route("/", scrobbling)
  .route("/", historyServers)
  .route("/", plex)
  .route("/", plugins)
  .route("/", mcp)
  .route("/", filesystem)
  .route("/", discovery)
  .route("/", news)
  .route("/", lyrics)
  .route("/", visualizer)
  .route("/", playEvents)
  .route("/", playQueue)
  .route("/", hubLink)
  .route("/", friendLibraries)
  .route("/", people)
  .route("/", shareLinks)
  .route("/", starPrompt)
  .route("/", wrapped)
  .route("/", lidarrFeed)
  .route("/", logs)
  .route("/", lounge)
  .route("/", forkMetadataProviders);

export const handleError: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  logger.error("system", "Request error:", error);
  return c.json({ error: "Internal server error" }, 500);
};

api.onError(handleError);
