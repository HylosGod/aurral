// What each Beets plugin contributes, so plugins discovered in the user's own
// Beets (`beet version`) can be shown as metadata providers in Aurral.
//
// Unknown plugins (third-party, or newer than this table) are still exposed as
// providers with kind "unknown": the user's Beets loaded them, so Aurral offers
// them. Only plugins known to be pure utilities (web UI, media-server updaters,
// query helpers...) are left out of the provider list; they are still reported
// in discovery so the settings page can show them.
//
// Self-contained: type-only import from ../metadata/types.ts, nothing else.

import type { ProviderCapability } from "../metadata/types.ts";

export type BeetsPluginKind =
  /** Autotagger metadata source: Beets asks it for candidate matches. */
  | "source"
  /** Adds data to matched items (art, lyrics, genres, fingerprints...). */
  | "enrichment"
  /** Rewrites/cleans tags or files (cleanup steps, not providers). */
  | "cleanup"
  /** Not metadata at all (UI, updaters, query helpers). */
  | "utility"
  | "unknown";

export type BeetsPluginInfo = {
  name: string;
  label: string;
  kind: BeetsPluginKind;
  /** What the plugin adds inside a Beets run. */
  contributes: readonly ProviderCapability[];
  description: string;
};

type Entry = Omit<BeetsPluginInfo, "name">;

const source = (label: string, contributes: ProviderCapability[], description: string): Entry => ({
  label,
  kind: "source",
  contributes,
  description,
});
const enrichment = (
  label: string,
  contributes: ProviderCapability[],
  description: string,
): Entry => ({
  label,
  kind: "enrichment",
  contributes,
  description,
});
const cleanup = (label: string, description: string): Entry => ({
  label,
  kind: "cleanup",
  contributes: [],
  description,
});
const utility = (label: string): Entry => ({
  label,
  kind: "utility",
  contributes: [],
  description: "",
});

const LOOKUP: ProviderCapability[] = ["artistSearch", "albumLookup", "trackLookup"];

const CATALOG: Record<string, Entry> = {
  // Autotagger sources
  musicbrainz: source(
    "MusicBrainz",
    [...LOOKUP, "genres"],
    "Beets' MusicBrainz autotagger source.",
  ),
  discogs: source(
    "Discogs",
    [...LOOKUP, "art", "genres"],
    "Discogs matches through Beets (token in your Beets config).",
  ),
  deezer: source("Deezer", [...LOOKUP, "art"], "Deezer matches through Beets."),
  spotify: source(
    "Spotify",
    [...LOOKUP, "art"],
    "Spotify matches through Beets (client ID/secret in your Beets config).",
  ),
  beatport: source("Beatport", LOOKUP, "Beatport matches through Beets."),
  beatport4: source("Beatport (beets-beatport4)", LOOKUP, "Third-party Beatport v4 source."),
  bandcamp: source(
    "Bandcamp (beetcamp)",
    [...LOOKUP, "art", "lyrics", "genres"],
    "Third-party Bandcamp source.",
  ),
  tidal: source("Tidal", LOOKUP, "Third-party Tidal source."),
  jiosaavn: source("JioSaavn", LOOKUP, "Third-party JioSaavn source."),
  chroma: source(
    "AcoustID (chroma)",
    ["fingerprint", "trackLookup"],
    "Chromaprint/AcoustID fingerprint matching.",
  ),
  mbsync: enrichment(
    "MusicBrainz sync (mbsync)",
    ["albumLookup", "trackLookup"],
    "Refreshes already-matched items from MusicBrainz.",
  ),
  // Enrichment
  fetchart: enrichment(
    "Album art (fetchart)",
    ["art"],
    "Fetches cover art from the sources set in your Beets config.",
  ),
  embedart: enrichment("Embed art (embedart)", ["art"], "Embeds cover art into files."),
  lyrics: enrichment("Lyrics", ["lyrics"], "Lyrics from LRCLIB/Genius/Tekstowo via Beets."),
  lastgenre: enrichment("Last.fm genres (lastgenre)", ["genres"], "Genres from Last.fm tags."),
  acousticbrainz: enrichment(
    "AcousticBrainz",
    [],
    "Audio descriptors (service is read-only/archived).",
  ),
  absubmit: enrichment("AcousticBrainz submit", [], "Audio analysis submission."),
  parentwork: enrichment("Parent work", [], "Classical parent-work metadata from MusicBrainz."),
  replaygain: enrichment("ReplayGain", [], "Loudness analysis."),
  autobpm: enrichment("Auto BPM", [], "BPM detection."),
  keyfinder: enrichment("Key finder", [], "Musical key detection."),
  mbcollection: enrichment("MusicBrainz collection", [], "Keeps a MusicBrainz collection in sync."),
  listenbrainz: enrichment("ListenBrainz", [], "Imports ListenBrainz play counts."),
  lastimport: enrichment("Last.fm import", [], "Imports Last.fm play counts."),
  // Cleanup steps
  ftintitle: cleanup("Feat. in title (ftintitle)", "Moves featured artists into the title."),
  zero: cleanup("Zero fields", "Blanks chosen tag fields."),
  scrub: cleanup("Scrub", "Removes extraneous tags."),
  the: cleanup("The", "Moves leading articles."),
  rewrite: cleanup("Rewrite", "Rewrites field values."),
  advancedrewrite: cleanup("Advanced rewrite", "Rule-based field rewrites."),
  substitute: cleanup("Substitute", "Path-format substitutions."),
  duplicates: cleanup("Duplicates", "Finds duplicate items."),
  missing: cleanup("Missing", "Lists missing tracks of albums."),
  badfiles: cleanup("Bad files", "Checks files for corruption."),
  edit: cleanup("Edit", "Interactive tag editing."),
  importadded: cleanup("Import added", "Keeps file mtimes as added dates."),
  convert: cleanup("Convert", "Transcodes files."),
  permissions: cleanup("Permissions", "Sets file permissions."),
  filefilter: cleanup("File filter", "Filters files on import."),
  ihate: cleanup("I hate", "Skips/warns on unwanted matches."),
  albumtypes: cleanup("Album types", "Formats album types for paths."),
  inline: cleanup("Inline", "Python path-format fields."),
  bucket: cleanup("Bucket", "Groups paths into buckets."),
  // Utilities (not providers)
  web: utility("Web UI"),
  aura: utility("AURA server"),
  bpd: utility("BPD server"),
  info: utility("Info"),
  export: utility("Export"),
  random: utility("Random"),
  play: utility("Play"),
  fuzzy: utility("Fuzzy search"),
  bareasc: utility("Bare-ASCII search"),
  types: utility("Types"),
  hook: utility("Hook"),
  smartplaylist: utility("Smart playlists"),
  playlist: utility("Playlist"),
  importfeeds: utility("Import feeds"),
  mpdupdate: utility("MPD update"),
  mpdstats: utility("MPD stats"),
  plexupdate: utility("Plex update"),
  kodiupdate: utility("Kodi update"),
  embyupdate: utility("Emby update"),
  subsonicupdate: utility("Subsonic update"),
  subsonicplaylist: utility("Subsonic playlist"),
  unimported: utility("Unimported"),
  loadext: utility("SQLite extensions"),
  limit: utility("Limit"),
  thumbnails: utility("Thumbnails"),
  ipfs: utility("IPFS"),
  metasync: utility("Metadata sync"),
  mbsubmit: utility("MusicBrainz submit"),
  freedesktop: utility("Freedesktop"),
  fish: utility("Fish completion"),
  fromfilename: cleanup("From filename", "Guesses tags from file names."),
  replace: cleanup("Replace", "Replaces files in the library."),
};

const PLUGIN_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Info for a loaded plugin; unknown names get kind "unknown". */
export function describeBeetsPlugin(name: string): BeetsPluginInfo {
  const entry = Object.hasOwn(CATALOG, name) ? CATALOG[name] : undefined;
  if (entry) return { name, ...entry };
  return {
    name,
    label: name,
    kind: "unknown",
    contributes: [],
    description: "Loaded by your Beets; Aurral doesn't know what it adds yet.",
  };
}

/** Plugins that become selectable providers in Aurral (sources, enrichment, unknown). */
export function providerPlugins(loaded: readonly string[]): BeetsPluginInfo[] {
  return [...new Set(loaded)]
    .filter((name) => PLUGIN_NAME.test(name))
    .map(describeBeetsPlugin)
    .filter(
      (info) => info.kind === "source" || info.kind === "enrichment" || info.kind === "unknown",
    );
}

/** Loaded plugins grouped by kind, for the discovery report. */
export function groupBeetsPlugins(loaded: readonly string[]) {
  const groups: Record<BeetsPluginKind, string[]> = {
    source: [],
    enrichment: [],
    cleanup: [],
    utility: [],
    unknown: [],
  };
  for (const name of new Set(loaded)) groups[describeBeetsPlugin(name).kind].push(name);
  return groups;
}

/** Built-in and well-known plugins worth checking for (sources, enrichment, cleanup). */
export const KNOWN_BEETS_PLUGINS: readonly string[] = Object.entries(CATALOG)
  .filter(([, entry]) => entry.kind !== "utility")
  .map(([name]) => name)
  .sort();
