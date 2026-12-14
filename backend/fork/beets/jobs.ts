// Allowlist of Beets jobs Aurral may run on the user's own Beets, and how each
// one is previewed before it is allowed to run for real.
//
//  - "pretend" jobs have a real dry-run flag in Beets (import --pretend,
//    mbsync --pretend): the preview runs the command itself with that flag.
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
  | "import"
  | "move"
  | "mbsync"
  | "fetchart"
  | "embedart"
  | "lyrics"
  | "lastgenre"
  | "replaygain"
  | "scrub"
  | "ftintitle"
  | "zero"
  | "fingerprint";

export type BeetsJob = {
  kind: BeetsJobKind;
  dryRun: boolean;
  /** Beets query terms (no options). Empty = the whole library for query jobs. */
  query?: string[];
  /** import only: absolute folders/files to import. */
  paths?: string[];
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
  import: job({
    command: "import",
    label: "Import",
    description:
      "Tag (and, per your Beets config, copy/move) new folders. Quiet mode: uncertain matches are skipped.",
    pretend: "--pretend",
    runFlags: ["--quiet"],
    takesPaths: true,
  }),
  mbsync: job({
    command: "mbsync",
    plugin: "mbsync",
    label: "MusicBrainz sync",
    description: "Refresh already-matched items from MusicBrainz.",
    pretend: "--pretend",
  }),
  move: job({
    command: "move",
    label: "Move / consolidate albums",
    description:
      "Move and rename album folders to match your Beets path format. Dry run lists every move before anything touches disk.",
    albums: true,
    pretend: "--pretend",
    runFlags: ["-a"],
  }),
  fetchart: job({
    command: "fetchart",
    plugin: "fetchart",
    label: "Fetch album art",
    description: "Fetch cover art for albums that have none.",
    albums: true,
    previewTerms: ["artpath::^$"],
    writesFiles: true,
  }),
  embedart: job({
    command: "embedart",
    plugin: "embedart",
    label: "Embed album art",
    description: "Embed each album's cover file into its tracks.",
    albums: true,
    runFlags: ["--yes"],
    previewTerms: ["artpath::."],
  }),
  lyrics: job({
    command: "lyrics",
    plugin: "lyrics",
    label: "Fetch lyrics",
    description: "Fetch lyrics for tracks that have none.",
    previewTerms: ["lyrics::^$"],
  }),
  lastgenre: job({
    command: "lastgenre",
    plugin: "lastgenre",
    label: "Last.fm genres",
    description: "Fill genres from Last.fm tags.",
    albums: true,
  }),
  replaygain: job({
    command: "replaygain",
    plugin: "replaygain",
    label: "ReplayGain",
    description: "Analyse loudness for tracks that have no ReplayGain yet.",
    previewTerms: ["replaygain_track_gain::^$"],
  }),
  scrub: job({
    command: "scrub",
    plugin: "scrub",
    label: "Scrub tags",
    description: "Remove extraneous tags, then rewrite Beets' own.",
  }),
  ftintitle: job({
    command: "ftintitle",
    plugin: "ftintitle",
    label: "Feat. into title",
    description: "Move featured artists from the artist field into the title.",
    previewTerms: ["artist::(?i)\\b(feat|ft|featuring)\\b"],
  }),
  zero: job({
    command: "zero",
    plugin: "zero",
    label: "Zero fields",
    description: "Blank the fields set in your zero plugin config.",
  }),
  fingerprint: job({
    command: "fingerprint",
    plugin: "chroma",
    label: "Fingerprint",
    description: "Store AcoustID fingerprints for tracks that have none.",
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

/** argv for the job (after any user config args): -c <overlay> <command> [flags] [query|paths]. */
export function buildBeetArgs(overlayPath: string, beetsJob: BeetsJob): string[] {
  const spec = BEETS_JOBS[beetsJob.kind];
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
