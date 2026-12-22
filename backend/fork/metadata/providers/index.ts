// The core provider set. Adding a provider = add a module here; it shows up in
// the settings UI automatically (disabled until the user enables it).
// Soulseek/slskd is intentionally absent: it is download-only, not metadata.
// Beets-backed providers (`beets:<plugin>`) are not listed here: they are
// created at runtime from the user's own Beets (see ./beets.ts).

import type { MetadataProvider } from "../types.ts";
import { acoustidProvider } from "./acoustid.ts";
import { coverartProvider } from "./coverart.ts";
import { deezerProvider } from "./deezer.ts";
import { discogsProvider } from "./discogs.ts";
import { lastfmProvider } from "./lastfm.ts";
import { lyricsProvider } from "./lyrics.ts";
import { musicbrainzProvider } from "./musicbrainz.ts";
import { spotifyProvider } from "./spotify.ts";
import { youtubeMusicProvider } from "./youtubeMusic.ts";

export const CORE_PROVIDERS: readonly MetadataProvider[] = [
  musicbrainzProvider,
  acoustidProvider,
  deezerProvider,
  spotifyProvider,
  discogsProvider,
  coverartProvider,
  lyricsProvider,
  lastfmProvider,
  youtubeMusicProvider,
];
