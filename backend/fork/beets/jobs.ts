// Allowlist of Beets jobs Aurral may run on the user's own Beets, and how each
// one is previewed before it is allowed to run for real.
//
//  - "pretend" jobs have a real dry-run flag in Beets (import --pretend,
//    move --pretend): the preview runs the command itself with that flag.
//  - "query" jobs have no dry-run flag: the preview is a read-only `beet ls`
//    of exactly the items/albums the job will touch.
//
// Every argv is rebuilt from the job spec here and checked by assertJobArgs, so
// a query string can't add options (`-d`, `--write` ...) and only this table's
// flags are ever passed.
//
// Self-contained: Node built-ins and sibling files only.

import path from "node:path";

export type BeetsJobKind =
  | "maintenance"
  | "import"
  | "retag"
  | "move"
  | "fetchart"
  | "embedart"
  | "lyrics"
  | "lastgenre"
  | "replaygain"
  | "scrub"
  | "ftintitle"
  | "zero"
  | "fingerprint";

/**
 * The safe, ordered chain that "Full clean-up" runs with one approval. Steps
 * whose plugin is not available are skipped (and listed in the preview).
 * `move` is appended only when the job sets `includeMove`.
 */
export const MAINTENANCE_STEPS: readonly BeetsJobKind[] = [
  "retag",
  "fetchart",
  "embedart",
  "lyrics",
  "lastgenre",
  "replaygain",
];

export type BeetsJob = {
  kind: BeetsJobKind;
  dryRun: boolean;
  /** Beets query terms (no options). Empty = the whole library for query jobs. */
  query?: string[];
  /** import only: absolute folders/files to import. */
  paths?: string[];
  /** maintenance only: also run the destructive move/rename step last. */
  includeMove?: boolean;
};

type JobSpec = {
  /** Beets subcommand. */
  command: string;
  /** The plugin that provides the command, null for core commands. */
  plugin: string | null;
  label: string;
  description: string;
  /** Album-level query (`ls -a`) for the preview. */
  albums: boolean;
  /** Dry-run flag, when Beets has one. */
  pretend: string | null;
  /** Fixed flags for the real run (non-interactive). */
  runFlags: string[];
  /** Extra query terms for the preview of a query job (what it will touch). */
  previewTerms: string[];
  /** import: positional paths instead of a query. */
  takesPaths: boolean;
  /** Writes tags or moves files (shown as a warning in the UI). */
  writesFiles: boolean;
};

const job = (
  spec: Partial<JobSpec> & Pick<JobSpec, "command" | "label" | "description">,
): JobSpec => ({
  plugin: null,
  albums: false,
  pretend: null,
  runFlags: [],
  previewTerms: [],
  takesPaths: false,
  writesFiles: true,
  ...spec,
});

export const BEETS_JOBS: Record<BeetsJobKind, JobSpec> = {
  maintenance: job({
    // Not a real `beet` subcommand: the runner expands it into the sequence
    // below and runs each step through the normal allowlist.
    command: "maintenance",
    label: "Full clean-up (tag, art, extras, organize)",
    description:
      "One approval runs the safe chain in order: re-tag across every metadata provider your Beets has enabled → fetch cover art → embed art → lyrics → genres → volume tags, then optionally move/rename files. Anything your Beets cannot run is skipped and listed in the preview. Use this when you just want an album or artist fixed end to end.",
    writesFiles: true,
  }),
  import: job({
    command: "import",
    label: "Import new folders",
    description:
      "Tag folders that are not in the library yet. Quiet mode skips anything it is unsure about, so a wrong match is never applied silently. Use this after adding new downloads.",
    pretend: "--pretend",
    runFlags: ["--quiet"],
    takesPaths: true,
  }),
  retag: job({
    command: "import",
    label: "Re-tag from all metadata providers",
    description:
      "Re-match albums against every metadata provider your Beets has enabled (MusicBrainz, Discogs, Deezer, Bandcamp, Spotify, Beatport and any others). Beets compares the candidates from all of them and applies the best match; uncertain matches are skipped so weak guesses never overwrite tags. This is the “fix the tagging” job and the first step of Full clean-up.",
    albums: true,
    runFlags: ["-L", "-I", "-q", "--quiet-fallback=skip", "-C", "-M", "-w"],
  }),
  move: job({
    command: "move",
    label: "Move / organize files",
    description:
      "Rename and move album folders so they match your Beets path format and agree with the tags. The preview lists every planned move; nothing touches disk until you approve. This is destructive but reversible only by moving files back.",
    albums: true,
    pretend: "--pretend",
    runFlags: ["-a"],
  }),
  fetchart: job({
    command: "fetchart",
    plugin: "fetchart",
    label: "Fetch cover art",
    description:
      "Download one cover image for each album that has none. Only albums with no art file are touched.",
    albums: true,
    previewTerms: ["artpath::^$"],
    writesFiles: true,
  }),
  embedart: job({
    command: "embedart",
    plugin: "embedart",
    label: "Embed cover art",
    description:
      "Write the album's cover image into every track's tags, so players show art even when there is no folder image. Albums without a cover file are skipped.",
    albums: true,
    runFlags: ["--yes"],
    previewTerms: ["artpath::."],
  }),
  lyrics: job({
    command: "lyrics",
    plugin: "lyrics",
    label: "Fetch lyrics",
    description: "Download lyrics for tracks that do not have any yet.",
    previewTerms: ["lyrics::^$"],
  }),
  lastgenre: job({
    command: "lastgenre",
    plugin: "lastgenre",
    label: "Fill genres (Last.fm)",
    description:
      "Fill the genre field from Last.fm tags. Which tags are used is set by your Beets lastgenre config.",
    albums: true,
  }),
  replaygain: job({
    command: "replaygain",
    plugin: "replaygain",
    label: "Add volume (ReplayGain) tags",
    description:
      "Measure each track's loudness and store ReplayGain tags so players can even out volume. Tracks that already have ReplayGain are skipped.",
    previewTerms: ["replaygain_track_gain::^$"],
  }),
  scrub: job({
    command: "scrub",
    plugin: "scrub",
    label: "Remove junk tags",
    description:
      "Delete non-standard/extra tags from files, then rewrite Beets' own tags. Use it on messy files; it does not change your metadata values.",
  }),
  ftintitle: job({
    command: "ftintitle",
    plugin: "ftintitle",
    label: "Move “feat.” into title",
    description:
      "Move featured artists out of the artist field and into the title, e.g. “Song (feat. Guest)”. Artists already written that way are skipped.",
    previewTerms: ["artist::(?i)\\b(feat|ft|featuring)\\b"],
  }),
  zero: job({
    command: "zero",
    plugin: "zero",
    label: "Clear chosen fields",
    description:
      "Blank the fields listed in your zero plugin config (often comments or custom tags). Nothing is blanked unless your config names it.",
  }),
  fingerprint: job({
    command: "fingerprint",
    plugin: "chroma",
    label: "Audio fingerprints",
    description:
      "Create Chroma/AcoustID fingerprints for tracks that lack them, so a track can be identified by its sound instead of its tags.",
    previewTerms: ["acoustid_fingerprint::^$"],
  }),
};

export const isBeetsJobKind = (value: unknown): value is BeetsJobKind =>
  typeof value === "string" && Object.hasOwn(BEETS_JOBS, value);

export const BEETS_JOB_KINDS: BeetsJobKind[] = Object.keys(BEETS_JOBS).filter(isBeetsJobKind);

export class BeetsJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BeetsJobError";
  }
}

/** A query term may not be (or smuggle) an option. */
function checkQuery(terms: readonly string[]) {
  for (const term of terms) {
    if (!term || term.startsWith("-") || /[\0\n\r]/.test(term))
      throw new BeetsJobError(`Refusing Beets query term: ${JSON.stringify(term)}`);
  }
}

function checkPaths(paths: readonly string[]) {
  for (const value of paths) {
    if (!path.isAbsolute(value) || value.includes("\0") || value.startsWith("-"))
      throw new BeetsJobError(`Import paths must be absolute: ${JSON.stringify(value)}`);
  }
}

/** Plugins a job needs, so the UI can disable jobs the local build can't run. */
export const jobPlugin = (kind: BeetsJobKind) => BEETS_JOBS[kind].plugin;

/** The steps a maintenance job asks for, in run order. */
export function maintenanceStepKinds(beetsJob: BeetsJob): BeetsJobKind[] {
  if (beetsJob.kind !== "maintenance") return [beetsJob.kind];
  const steps = [...MAINTENANCE_STEPS];
  if (beetsJob.includeMove === true) steps.push("move");
  return steps;
}

/** argv for the job (after any user config args): -c <overlay> <command> [flags] [query|paths]. */
export function buildBeetArgs(overlayPath: string, beetsJob: BeetsJob): string[] {
  const spec = BEETS_JOBS[beetsJob.kind];
  if (beetsJob.kind === "maintenance")
    throw new BeetsJobError("Full clean-up runs as a sequence of individual jobs.");
  const query = beetsJob.query ?? [];
  const paths = beetsJob.paths ?? [];
  if (spec.takesPaths && paths.length === 0)
    throw new BeetsJobError("Import needs at least one path.");
  checkQuery(query);
  checkPaths(paths);
  const pretendFlags = spec.pretend ? [spec.pretend] : null;
  const flags = beetsJob.dryRun ? pretendFlags : spec.runFlags;
  if (!flags)
    throw new BeetsJobError(`${spec.command} has no dry-run flag; preview it with previewArgs().`);
  return ["-c", overlayPath, spec.command, ...flags, ...(spec.takesPaths ? paths : query)];
}

/** Read-only preview argv for a job: the pretend run, or a `beet ls` of what it touches. */
export function previewArgs(overlayPath: string, beetsJob: BeetsJob, format: string) {
  const spec = BEETS_JOBS[beetsJob.kind];
  if (beetsJob.kind === "maintenance")
    throw new BeetsJobError("Full clean-up previews each step separately.");
  if (spec.pretend)
    return { readOnly: false, args: buildBeetArgs(overlayPath, { ...beetsJob, dryRun: true }) };
  const query = beetsJob.query ?? [];
  checkQuery(query);
  return {
    readOnly: true,
    args: [
      "-c",
      overlayPath,
      "ls",
      ...(spec.albums ? ["-a"] : []),
      "-f",
      format,
      ...query,
      ...spec.previewTerms,
    ],
  };
}

/** Throws unless argv is exactly what buildBeetArgs makes for this job. */
export function assertJobArgs(beetsJob: BeetsJob, args: readonly string[]) {
  const spec = BEETS_JOBS[beetsJob.kind];
  if (args[0] !== "-c" || args[2] !== spec.command)
    throw new BeetsJobError(`Refusing Beets argv for ${beetsJob.kind}.`);
  const expected = buildBeetArgs(args[1] ?? "", beetsJob);
  if (expected.length !== args.length || expected.some((value, index) => value !== args[index]))
    throw new BeetsJobError(`Refusing Beets argv for ${beetsJob.kind}.`);
}
