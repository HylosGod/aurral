// Build the Aurral-managed Beets config OVERLAY from UI selections.
//
// Bring-your-own-Beets: the overlay is a separate file, e.g.
// <data dir>/fork/beets/overlay.yaml. Aurral runs `beet -c <overlay> ...`, which
// Beets applies ON TOP OF the user's own config (user config is read first, the
// -c file overrides only the keys it sets). The user's own config.yaml is never
// written or modified.
//
// Plugins: Beets REPLACES list values from an overlay rather than appending, so
// the overlay's `plugins:` is the full wanted list: the user's own configured
// plugins plus the ones turned on in Aurral's UI. Only plugins the local build
// actually has (discovered via `beet version`) are offered or written.
// Secrets are masked in previews and run logs.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MetadataProvider, ProviderSettings } from "../metadata/types.ts";

export type CleanupSelections = {
  /** Beets plugin names the user turned on in Aurral's cleanup/enrichment UI. */
  enabledSteps: string[];
  /** Per-step options (e.g. zero.fields), written as that plugin's block. */
  stepOptions?: Record<string, Record<string, unknown>>;
  /** Optional overrides. Omit to keep the user's own Beets values. */
  libraryDir?: string;
  beetsLibraryDb?: string;
  /** Beets path format strings, e.g. { default: "$albumartist/$album%aunique{}/$track $title" }. */
  paths?: Record<string, string>;
  /** Move files (true) or copy (false) on import. Omit to keep the user's value. */
  move?: boolean;
  /** Merge re-imported albums into the existing library instead of prompting/skipping duplicate albums. */
  mergeDuplicates?: boolean;
};

export type BeetsConfig = Record<string, unknown> & { plugins?: string[] };

export type OverlayInput = {
  providers: { provider: MetadataProvider; settings: ProviderSettings }[];
  selections: CleanupSelections;
  /** Plugins Beets loaded in the local build (from `beet version`). Empty = none discovered. */
  discoveredPlugins: string[];
  /** Plugins listed in the user's own Beets config (from `beet config`), kept as-is. */
  userPlugins: string[];
};

export type OverlayResult = {
  overlay: BeetsConfig;
  /** UI picks skipped because the local build did not report them. */
  skippedPlugins: string[];
  /** Enabled Aurral providers whose Beets plugin is missing from the local build. */
  unsupportedProviders: string[];
};

type BlockBuilder = (settings: ProviderSettings) => Record<string, unknown>;

const credential = (settings: ProviderSettings, key: string) => settings.credentials[key] ?? "";

// Per-provider credential/option blocks, keyed by provider id. Only keys the
// user actually set are written, so anything else keeps the user's own Beets
// value (the overlay is merged on top of their config).
const pick = (options: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(
    keys.flatMap((key) => (options[key] === undefined ? [] : [[key, options[key]]])),
  );

const withSecret = (block: Record<string, unknown>, key: string, value: string) =>
  value ? { ...block, [key]: value } : block;

const PROVIDER_BLOCKS: Record<string, BlockBuilder> = {
  musicbrainz: (settings) => ({
    musicbrainz: pick(settings.options, ["searchlimit", "extra_tags", "genres", "external_ids"]),
  }),
  discogs: (settings) => ({
    discogs: withSecret(
      pick(settings.options, ["source_weight", "index_tracks", "append_style_genre"]),
      "user_token",
      credential(settings, "token"),
    ),
  }),
  spotify: (settings) => ({
    spotify: withSecret(
      withSecret(
        pick(settings.options, ["source_weight", "mode", "tiebreak"]),
        "client_id",
        credential(settings, "clientId"),
      ),
      "client_secret",
      credential(settings, "clientSecret"),
    ),
  }),
  deezer: (settings) => ({ deezer: pick(settings.options, ["source_weight", "search_limit"]) }),
  bandcamp: (settings) => ({
    bandcamp: pick(settings.options, [
      "source_weight",
      "data_source_mismatch_penalty",
      "include_digital_only_tracks",
      "search_max",
      "art",
      "exclude_extra_fields",
    ]),
  }),
  beatport: (settings) => ({
    beatport: withSecret(
      pick(settings.options, ["source_weight", "search_limit", "username", "password"]),
      "password",
      credential(settings, "password"),
    ),
  }),
  beatport4: (settings) => ({
    beatport4: withSecret(
      withSecret(
        pick(settings.options, [
          "source_weight",
          "data_source_mismatch_penalty",
          "search_limit",
          "tokenfile",
          "username",
          "password",
          "art",
          "art_mode",
          "genres",
        ]),
        "password",
        credential(settings, "password"),
      ),
      "username",
      credential(settings, "username"),
    ),
  }),
  tidal: (settings) => ({
    tidal: withSecret(
      pick(settings.options, ["source_weight", "search_limit", "tokenfile", "country"]),
      "tokenfile",
      credential(settings, "tokenfile"),
    ),
  }),
  jiosaavn: (settings) => ({
    jiosaavn: pick(settings.options, ["source_weight", "search_limit"]),
  }),
  acoustid: (settings) => ({
    acoustid: withSecret({}, "apikey", credential(settings, "apiKey")),
    chroma: pick(settings.options, ["auto"]),
  }),
  lastfm: (settings) => ({
    lastfm: withSecret({}, "api_key", credential(settings, "apiKey")),
    lastgenre: {
      count: 3,
      source: "album",
      ...pick(settings.options, [
        "count",
        "source",
        "canonical",
        "whitelist",
        "min_weight",
        "fallback",
        "force",
      ]),
    },
  }),
  coverart: (settings) => ({
    fetchart: {
      sources: settings.options.sources ?? ["filesystem", "coverart", "itunes", "albumart"],
      ...pick(settings.options, ["minwidth", "maxwidth", "enforce_ratio", "cautious"]),
    },
    embedart: pick(settings.options, ["remove_art_file", "maxwidth"]),
  }),
  lyrics: (settings) => ({
    lyrics: {
      ...pick(settings.options, ["sources", "synced", "force", "auto"]),
      ...withSecret({}, "genius_api_key", credential(settings, "geniusToken")),
    },
  }),
};

/** Blocks for cleanup/enrichment steps, from the step options the user set in Aurral. */
export const STEP_BLOCKS: Record<
  string,
  (options: Record<string, unknown>) => Record<string, unknown>
> = {
  replaygain: (options) => ({
    replaygain: pick(options, ["backend", "overwrite", "targetlevel", "peak"]),
  }),
  zero: (options) => ({
    zero: pick(options, ["fields", "keep_fields", "update_database", "comments"]),
  }),
  scrub: (options) => ({ scrub: pick(options, ["auto"]) }),
  ftintitle: (options) => ({ ftintitle: pick(options, ["drop", "format", "auto"]) }),
  fetchart: (options) => ({ fetchart: pick(options, ["sources", "minwidth", "maxwidth"]) }),
  embedart: (options) => ({ embedart: pick(options, ["remove_art_file", "maxwidth"]) }),
  lyrics: (options) => ({ lyrics: pick(options, ["sources", "synced", "force"]) }),
  lastgenre: (options) => ({ lastgenre: pick(options, ["count", "source", "canonical", "force"]) }),
  chroma: (options) => ({ chroma: pick(options, ["auto"]) }),
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Deep merge for overlay blocks (later wins; arrays replace). */
export function mergeBlocks(target: Record<string, unknown>, block: Record<string, unknown>) {
  for (const [key, value] of Object.entries(block)) {
    const current = target[key];
    target[key] =
      isPlainRecord(current) && isPlainRecord(value) ? mergeBlocks({ ...current }, value) : value;
  }
  return target;
}

/** Steps and providers turned on in Aurral, split into what the local build has and what it lacks. */
function pickSupportedPlugins(input: OverlayInput) {
  const supported = new Set(input.discoveredPlugins);
  const picked: string[] = [];
  const skippedPlugins: string[] = [];
  const unsupportedProviders: string[] = [];
  const enabledProviderBlocks: Record<string, unknown> = {};

  for (const step of input.selections.enabledSteps) {
    (supported.has(step) ? picked : skippedPlugins).push(step);
  }
  for (const { provider, settings } of input.providers) {
    if (!settings.enabled) continue;
    const available = provider.beetsPlugins.filter((plugin) => supported.has(plugin));
    if (provider.beetsPlugins.length > 0 && available.length === 0)
      unsupportedProviders.push(provider.id);
    picked.push(...available);
    if (available.length > 0) {
      // Core providers use their own id (e.g. coverart) while Beets-discovered
      // providers are `beets:<plugin>`; accept a block keyed by either so every
      // enabled provider's options reach Beets.
      const blocks = [provider.id, ...provider.beetsPlugins]
        .map((key) => PROVIDER_BLOCKS[key])
        .filter((builder): builder is BlockBuilder => Boolean(builder));
      for (const build of new Set(blocks)) mergeBlocks(enabledProviderBlocks, build(settings));
    }
  }
  return { picked, skippedPlugins, unsupportedProviders, enabledProviderBlocks };
}

function withStepBlocks(
  overlay: BeetsConfig,
  picked: readonly string[],
  stepOptions: Record<string, Record<string, unknown>> | undefined,
) {
  for (const step of picked) {
    const options = stepOptions?.[step];
    const block = options ? STEP_BLOCKS[step]?.(options) : undefined;
    if (block) mergeBlocks(overlay, block);
  }
  for (const [key, value] of Object.entries(overlay)) {
    if (isPlainRecord(value) && Object.keys(value).length === 0) delete overlay[key];
  }
  return overlay;
}

export function buildBeetsOverlay(input: OverlayInput): OverlayResult {
  const { selections } = input;
  const { picked, skippedPlugins, unsupportedProviders, enabledProviderBlocks } =
    pickSupportedPlugins(input);

  const overlay = withStepBlocks({ ...enabledProviderBlocks }, picked, selections.stepOptions);
  if (selections.libraryDir) overlay.directory = selections.libraryDir;
  if (selections.beetsLibraryDb) overlay.library = selections.beetsLibraryDb;
  if (selections.paths) overlay.paths = selections.paths;
  const importBlock: Record<string, unknown> = isPlainRecord(overlay.import)
    ? { ...overlay.import }
    : {};
  if (selections.move !== undefined) {
    importBlock.move = selections.move;
    importBlock.copy = !selections.move;
  }
  // Re-importing albums that are already in the library (library-mode autotag)
  // must merge into them; quiet mode otherwise treats them as duplicates and skips.
  if (selections.mergeDuplicates) importBlock.duplicate_action = "merge";
  if (Object.keys(importBlock).length > 0) overlay.import = importBlock;
  const plugins = [...new Set([...input.userPlugins, ...picked])].sort();
  if (plugins.length > 0) overlay.plugins = plugins;
  return { overlay, skippedPlugins, unsupportedProviders };
}

const SECRET_KEYS = /token|secret|apikey|api_key|password/i;

/** Same config with secrets blanked, for the run log and the UI preview. */
export function redactBeetsConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactBeetsConfig);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        SECRET_KEYS.test(key) ? "***" : redactBeetsConfig(inner),
      ]),
    );
  }
  return value;
}

// --- YAML + overlay file -------------------------------------------------
// A tiny YAML writer for the overlay's plain data (objects, arrays, strings,
// numbers, booleans, null). Strings are always double-quoted JSON strings,
// which are valid YAML, so no value can turn into YAML syntax.

const yamlScalar = (value: unknown): string => {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  return JSON.stringify(String(value));
};

const yamlKey = (key: string) =>
  /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : JSON.stringify(key);

function yamlLines(value: unknown, indent: string): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}[]`];
    return value.flatMap((item) => {
      if (isPlainRecord(item) || Array.isArray(item)) {
        const [first = "", ...rest] = yamlLines(item, `${indent}  `);
        return [`${indent}- ${first.trimStart()}`, ...rest];
      }
      return [`${indent}- ${yamlScalar(item)}`];
    });
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return [`${indent}{}`];
    return entries.flatMap(([key, inner]) => {
      if (Array.isArray(inner) && inner.length === 0) return [`${indent}${yamlKey(key)}: []`];
      if (isPlainRecord(inner) && Object.keys(inner).length === 0)
        return [`${indent}${yamlKey(key)}: {}`];
      if (Array.isArray(inner) || isPlainRecord(inner))
        return [`${indent}${yamlKey(key)}:`, ...yamlLines(inner, `${indent}  `)];
      return [`${indent}${yamlKey(key)}: ${yamlScalar(inner)}`];
    });
  }
  return [`${indent}${yamlScalar(value)}`];
}

export function toYaml(value: BeetsConfig) {
  return `# Written by Aurral (fork). Applied on top of your own Beets config with -c.\n# Your own config is never edited.\n${yamlLines(value, "").join("\n")}\n`;
}

/**
 * Write the overlay into Aurral's fork data dir with mode 0600 (it may hold
 * provider tokens). Never writes anywhere else; the file name carries the
 * content hash so a preview and its approved run use byte-identical config.
 */
export function writeOverlayFile(dir: string, overlay: BeetsConfig) {
  const text = toYaml(overlay);
  const hash = createHash("sha256").update(text).digest("hex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `overlay-${hash.slice(0, 16)}.yaml`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return { path: file, hash, text };
}
