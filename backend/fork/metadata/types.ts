// Fork-only metadata provider contract. Lives outside upstream code so rebases on
// lklynet/aurral stay clean. See docs/FORK.md.
//
// Design goal: "if Beets can do it, Aurral can do it". Every provider is a
// user-selectable setting (enabled flag + priority + credentials stored in
// fork.db), never hardcoded on.

export type ProviderCapability =
  | "artistSearch"
  | "artistCatalog"
  | "artistBio"
  | "albumLookup"
  | "trackLookup"
  | "fingerprint"
  | "art"
  | "lyrics"
  | "genres";

/** A credential field the settings UI renders for a provider (token, login, key...). */
export type CredentialField = {
  key: string;
  label: string;
  kind: "token" | "apiKey" | "clientId" | "clientSecret" | "username" | "password";
  /** Secret fields are encrypted at rest and never returned to the client. */
  secret: boolean;
  helpUrl?: string;
  /** Optional fields are shown and stored, but never block the provider. */
  optional?: boolean;
};

/** Per-provider user settings, persisted in fork.db (fork_provider_settings). */
export type ProviderSettings = {
  enabled: boolean;
  /** Lower number wins when results are merged. */
  priority: number;
  /** Decrypted credential values keyed by CredentialField.key. Never logged. */
  credentials: Record<string, string>;
  /** Provider-specific options (e.g. Discogs "prefer masters"). */
  options: Record<string, unknown>;
};

/** Where an entity came from, so merged results stay traceable. */
export type SourceRef = { providerId: string; externalId: string; url?: string | null };

/** What the caller already knows about the album (cached refs, MBID). */
export type AlbumLookupHints = {
  sources?: SourceRef[];
  mbid?: string | null;
};

export type ProviderArtist = {
  name: string;
  sortName?: string | null;
  disambiguation?: string | null;
  /** MusicBrainz ID when known. Provider-only artists have none and get a fork-local ID. */
  mbid?: string | null;
  imageUrl?: string | null;
  genres?: string[];
  sources: SourceRef[];
};

/** A same-album version (standard, deluxe, expanded, anniversary...). */
export type ProviderEdition = {
  id: string;
  name: string;
  date?: string | null;
  trackCount?: number | null;
  primary?: boolean;
  tracks?: ProviderTrack[];
  sources: SourceRef[];
};

export type ProviderAlbum = {
  title: string;
  artistName: string;
  /** "album" | "ep" | "single" | ... */
  primaryType?: string | null;
  releaseDate?: string | null;
  coverUrl?: string | null;
  mbid?: string | null;
  explicit?: boolean | null;
  trackCount?: number | null;
  /** Filled by providers that can return an album page (not just a search hit). */
  tracks?: ProviderTrack[];
  /** Other confident versions of this album, used for the deluxe-by-default merge. */
  editions?: ProviderEdition[];
  sources: SourceRef[];
};

export type ProviderTrack = {
  title: string;
  artistName: string;
  albumTitle?: string | null;
  durationMs?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  isrc?: string | null;
  mbid?: string | null;
  explicit?: boolean | null;
  /** 30-second preview when the provider supplies one (Deezer/Spotify). */
  previewUrl?: string | null;
  sources: SourceRef[];
};

export type ProviderLyrics = { plain: string | null; synced: string | null; sources: SourceRef[] };

export type ProviderArt = {
  url: string;
  kind: "front" | "back" | "artist" | "other";
  sources: SourceRef[];
};

export type FingerprintMatch = {
  score: number;
  recordingMbid?: string | null;
  track?: ProviderTrack | null;
  sources: SourceRef[];
};

export type ProviderContext = {
  settings: ProviderSettings;
  signal?: AbortSignal;
};

/**
 * A metadata provider. Every method is optional and must match a declared
 * capability. Methods return empty results (not throw) when the provider simply
 * has nothing; they throw only on real failures so the registry can report them.
 */
export type MetadataProvider = {
  id: string;
  displayName: string;
  description: string;
  capabilities: readonly ProviderCapability[];
  requiredCredentials: readonly CredentialField[];
  /** Defaults applied before the user touches settings. Only keyless providers default to enabled. */
  defaults: Pick<ProviderSettings, "enabled" | "priority">;
  /** Matching Beets plugin(s). The overlay uses one only if the user's own Beets build reports it loaded. */
  beetsPlugins: readonly string[];
  /**
   * "core" (built in, queried live by Aurral) or "beets" (a plugin discovered in
   * the user's own Beets; it works inside Beets runs and its results reach
   * Aurral through the Beets library sync). Omitted = "core".
   */
  origin?: "core" | "beets";
  /** For Beets providers: loaded by the user's Beets, or installed but not enabled there. */
  beetsStatus?: "loaded" | "installed";
  /** For Beets providers: what the plugin adds inside a Beets run (shown in the UI). */
  contributes?: readonly ProviderCapability[];

  searchArtists?(query: string, ctx: ProviderContext): Promise<ProviderArtist[]>;
  getArtistCatalog?(artist: ProviderArtist, ctx: ProviderContext): Promise<ProviderAlbum[]>;
  /** Short biography text for the artist page's About section. */
  getArtistBio?(artist: ProviderArtist, ctx: ProviderContext): Promise<string | null>;
  lookupAlbum?(
    artistName: string,
    albumTitle: string,
    ctx: ProviderContext,
    hints?: AlbumLookupHints,
  ): Promise<ProviderAlbum | null>;
  lookupTrack?(
    artistName: string,
    trackTitle: string,
    ctx: ProviderContext,
  ): Promise<ProviderTrack[]>;
  fingerprint?(filePath: string, ctx: ProviderContext): Promise<FingerprintMatch[]>;
  getArt?(album: ProviderAlbum, ctx: ProviderContext): Promise<ProviderArt[]>;
  getLyrics?(track: ProviderTrack, ctx: ProviderContext): Promise<ProviderLyrics | null>;
  getGenres?(
    artistName: string,
    albumTitle: string | null,
    ctx: ProviderContext,
  ): Promise<string[]>;
};

export class ProviderNotConfiguredError extends Error {
  constructor(providerId: string, missing: string[]) {
    super(`${providerId} is missing credentials: ${missing.join(", ")}`);
    this.name = "ProviderNotConfiguredError";
  }
}
