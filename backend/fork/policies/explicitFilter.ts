// Version type: which versions of a song the user wants in his library.
//  - explicitOnly (default): keep explicit versions; clean/radio edits are
//    stripped by clean-version stripping (cleanVersion.ts).
//  - cleanOnly: the reverse; explicit copies that have a clean partner are stripped.
//  - both: keep both; clean-version stripping only flags, never auto-selects.
// Scopes stack: artist overrides genre overrides global. Unknown explicitness
// is always kept (nothing silently disappears).

export type VersionType = "explicitOnly" | "cleanOnly" | "both";

export type VersionTypeSettings = {
  global: VersionType;
  /** Key: artist MBID or lower-cased artist name. */
  byArtist: Record<string, VersionType>;
  /** Key: lower-cased genre. */
  byGenre: Record<string, VersionType>;
};

export const DEFAULT_VERSION_TYPE_SETTINGS: VersionTypeSettings = {
  global: "explicitOnly",
  byArtist: {},
  byGenre: {},
};

export const isVersionType = (value: unknown): value is VersionType =>
  value === "explicitOnly" || value === "cleanOnly" || value === "both";

function parseScope(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, mode]) =>
      key && key.length <= 200 && isVersionType(mode) ? [[key.toLowerCase(), mode]] : [],
    ),
  );
}

/** Accepts the stored object or a bare version type string. */
export function parseVersionTypeSettings(value: unknown): VersionTypeSettings {
  if (isVersionType(value)) return { ...DEFAULT_VERSION_TYPE_SETTINGS, global: value };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return DEFAULT_VERSION_TYPE_SETTINGS;
  const global = "global" in value && isVersionType(value.global) ? value.global : "explicitOnly";
  return {
    global,
    byArtist: parseScope("byArtist" in value ? value.byArtist : null),
    byGenre: parseScope("byGenre" in value ? value.byGenre : null),
  };
}

export function effectiveVersionType(
  settings: VersionTypeSettings,
  { artistKeys, genres }: { artistKeys: (string | null | undefined)[]; genres: string[] },
): VersionType {
  for (const key of artistKeys) {
    const mode = key ? settings.byArtist[key.toLowerCase()] : undefined;
    if (mode) return mode;
  }
  for (const genre of genres) {
    const mode = settings.byGenre[genre.toLowerCase()];
    if (mode) return mode;
  }
  return settings.global;
}
