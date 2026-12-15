// Beets jobs end to end: build the overlay from Aurral's settings, write it to
// the fork data dir (0600), preview (pretend run or read-only `beet ls` of
// what the job touches), let the user approve that exact preview, then run it
// through the allowlisted runner with a per-run log.
//
// The user's own Beets config and library are never written by Aurral; the
// job itself (e.g. fetchart) does what Beets does, only after approval.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  BEETS_JOBS,
  buildBeetsOverlay,
  isBeetsJobKind,
  maintenanceStepKinds,
  previewArgs,
  redactBeetsConfig,
  runBeetsJob,
  runReadOnlyBeet,
  toContainerPath,
  toYaml,
  writeOverlayFile,
  type BeetsConfig,
  type BeetsDiscovery,
  type BeetsJob,
  type BeetsJobKind,
  type BeetLocation,
  type ExecFn,
  type SpawnFn,
} from "../beets/index.ts";
import { readForkSetting } from "../db/forkSettings.ts";
import type { ProviderRegistry } from "../metadata/registry.ts";
import { readBeetsSource } from "../outsideIndex/store.ts";

export type BeetsJobDeps = {
  discovery: BeetsDiscovery;
  registry: ProviderRegistry;
  /** Folder for overlays and logs (fork data dir). */
  dataDir: string;
  exec?: ExecFn;
  spawnFn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
};

export class BeetsJobStateError extends Error {
  readonly status: 404 | 409 | 400;
  constructor(message: string, status: 404 | 409 | 400 = 409) {
    super(message);
    this.name = "BeetsJobStateError";
    this.status = status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Same overlay with secrets blanked, as plain config, for previews. */
function redacted(overlay: BeetsConfig): BeetsConfig {
  const value = redactBeetsConfig(overlay);
  return isRecord(value) ? value : {};
}

export function parseBeetsJob(value: unknown): BeetsJob {
  if (!isRecord(value) || !isBeetsJobKind(value.kind))
    throw new BeetsJobStateError("Unknown Beets job.", 400);
  const list = (entry: unknown) =>
    Array.isArray(entry)
      ? entry.filter((item): item is string => typeof item === "string").slice(0, 200)
      : [];
  return { kind: value.kind, dryRun: false, query: list(value.query), paths: list(value.paths), includeMove: value.includeMove === true };
}

/** The overlay for Aurral's Beets runs, from provider settings and the cleanup/enrichment steps. */
export function buildJobOverlay(
  forkDb: Database.Database,
  deps: Pick<BeetsJobDeps, "discovery" | "registry">,
) {
  const steps = readForkSetting(forkDb, "beetsJobs");
  const loaded = deps.discovery.probe?.plugins ?? [];
  const installed = deps.discovery.installed?.notEnabled ?? [];
  const disabled = new Set(deps.discovery.disabledPlugins);
  const userPlugins = [...new Set([...loaded, ...deps.discovery.configuredPlugins])].filter(
    (name) => !disabled.has(name),
  );
  return buildBeetsOverlay({
    providers: deps.registry.list(),
    selections: {
      enabledSteps: steps.enabledSteps,
      stepOptions: steps.stepOptions,
      mergeDuplicates: true,
    },
    discoveredPlugins: [...loaded, ...installed],
    userPlugins,
  });
}

function overlayDir(dataDir: string) {
  return path.join(dataDir, "beets", "overlays");
}

function logPathFor(dataDir: string, name: string) {
  return path.join(dataDir, "beets", "logs", `${name}.log`);
}

function requireRunnable(job: BeetsJob, deps: BeetsJobDeps, plugins: readonly string[]) {
  const location = deps.discovery.location;
  if (!location)
    throw new BeetsJobStateError("No runnable Beets (mount-only mode or Beets not found).");
  const plugin = BEETS_JOBS[job.kind].plugin;
  if (plugin && !plugins.includes(plugin))
    throw new BeetsJobStateError(
      `${BEETS_JOBS[job.kind].label} needs the ${plugin} plugin; turn it on as a step or provider first.`,
    );
  return location;
}

function overlayForBeets(forkDb: Database.Database, overlayPath: string) {
  const { connector } = readBeetsSource(forkDb).settings;
  if (connector.mode !== "container") return overlayPath;
  const mapped = toContainerPath(overlayPath, connector.containerPathMappings);
  if (!mapped)
    throw new BeetsJobStateError(
      "Container mode: add a container path mapping that covers Aurral's data folder so Beets can read the overlay.",
    );
  return mapped;
}

const LS_FORMAT = "$id\u001f$albumartist - $album\u001f$title";

function readLogTail(file: string, lines = 200) {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

async function computeStepPreview(
  forkDb: Database.Database,
  job: BeetsJob,
  deps: BeetsJobDeps,
  overlay: { path: string; plugins: string[] },
) {
  const location = requireRunnable(job, deps, overlay.plugins);
  const { connector } = readBeetsSource(forkDb).settings;
  const beetsOverlay = overlayForBeets(forkDb, overlay.path);
  const preview = previewArgs(beetsOverlay, job, LS_FORMAT);
  if (preview.readOnly) {
    const { stdout } = await runReadOnlyBeet(location, preview.args, {
      settings: connector,
      exec: deps.exec,
      env: deps.env,
      timeoutMs: 300_000,
      maxBuffer: 256 * 1024 ** 2,
    });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    return {
      kind: "query" as const,
      count: lines.length,
      sample: lines.slice(0, 50).map((line) => line.split("\u001f").slice(1).join(" — ")),
      outputHash: createHash("sha256").update(stdout).digest("hex"),
    };
  }
  const logPath = logPathFor(deps.dataDir, `preview-${job.kind}-${Date.now()}`);
  const result = await runBeetsJob(
    location,
    { ...job, dryRun: true },
    {
      settings: connector,
      overlayPath: overlay.path,
      overlayPathForBeets: beetsOverlay,
      logPath,
      spawnFn: deps.spawnFn,
      env: deps.env,
      timeoutMs: 3600_000,
    },
  );
  if (result.status !== "ok") throw new BeetsJobStateError(`Dry run failed; see ${logPath}.`);
  const lines = readLogTail(logPath, 400);
  return {
    kind: "pretend" as const,
    count: lines.length,
    sample: lines.slice(0, 100),
    outputHash: createHash("sha256").update(lines.join("\n")).digest("hex"),
    logPath,
  };
}

type StepPreview = Awaited<ReturnType<typeof computeStepPreview>>;

/**
 * Preview one job. A maintenance job previews every step it will run, in
 * order, and skips steps whose plugin this Beets does not have.
 */
async function computePreview(
  forkDb: Database.Database,
  job: BeetsJob,
  deps: BeetsJobDeps,
  overlay: { path: string; plugins: string[] },
): Promise<
  | StepPreview
  | {
      kind: "sequence";
      count: number;
      sample: string[];
      outputHash: string;
      steps: { kind: BeetsJobKind; mode: StepPreview["kind"]; count: number; sample: string[] }[];
      skipped: BeetsJobKind[];
    }
> {
  if (job.kind !== "maintenance") return computeStepPreview(forkDb, job, deps, overlay);
  const steps: {
    kind: BeetsJobKind;
    mode: StepPreview["kind"];
    count: number;
    sample: string[];
    outputHash: string;
  }[] = [];
  const skipped: BeetsJobKind[] = [];
  for (const kind of maintenanceStepKinds(job)) {
    const plugin = BEETS_JOBS[kind].plugin;
    if (plugin && !overlay.plugins.includes(plugin)) {
      skipped.push(kind);
      continue;
    }
    const step = await computeStepPreview(forkDb, { ...job, kind }, deps, overlay);
    steps.push({
      kind,
      mode: step.kind,
      count: step.count,
      sample: step.sample.slice(0, 10),
      outputHash: step.outputHash,
    });
  }
  if (steps.length === 0)
    throw new BeetsJobStateError(
      "No step of Full clean-up is available in your Beets. Turn on the needed plugins or run a single job.",
    );
  return {
    kind: "sequence",
    count: steps.reduce((total, step) => total + step.count, 0),
    sample: steps.flatMap((step) => step.sample.map((line) => `[${step.kind}] ${line}`)),
    outputHash: createHash("sha256")
      .update(steps.map((step) => `${step.kind}:${step.outputHash}`).join("\n"))
      .digest("hex"),
    steps: steps.map(({ outputHash: _hash, ...rest }) => rest),
    skipped,
  };
}

type JobRow = {
  id: number;
  kind: string;
  job_json: string;
  overlay_path: string;
  overlay_hash: string;
  preview_hash: string;
  preview_json: string;
  status: string;
  run_id: number | null;
  created_at: number;
};

/** Write the overlay, preview the job, and store the preview for approval. */
export async function previewBeetsJob(
  forkDb: Database.Database,
  input: unknown,
  deps: BeetsJobDeps,
) {
  const job = parseBeetsJob(input);
  const { overlay, skippedPlugins, unsupportedProviders } = buildJobOverlay(forkDb, deps);
  const file = writeOverlayFile(overlayDir(deps.dataDir), overlay);
  const preview = await computePreview(forkDb, job, deps, {
    path: file.path,
    plugins: overlay.plugins ?? [],
  });
  const previewHash = createHash("sha256")
    .update(JSON.stringify(job))
    .update(file.hash)
    .update(preview.outputHash)
    .digest("hex");
  const view = {
    job,
    preview,
    overlayYaml: toYaml(redacted(overlay)),
    skippedPlugins,
    unsupportedProviders,
    writesFiles: BEETS_JOBS[job.kind].writesFiles,
  };
  const result = forkDb
    .prepare(
      "INSERT INTO fork_beets_jobs (kind, job_json, overlay_path, overlay_hash, preview_hash, preview_json, status) VALUES (?, ?, ?, ?, ?, ?, 'previewed')",
    )
    .run(job.kind, JSON.stringify(job), file.path, file.hash, previewHash, JSON.stringify(view));
  return { jobId: Number(result.lastInsertRowid), hash: previewHash, ...view };
}

function startRun(forkDb: Database.Database, row: JobRow) {
  try {
    const result = forkDb
      .prepare(
        "INSERT INTO fork_beets_runs (started_at, dry_run, status, config_hash, job_id, kind) VALUES (unixepoch(), 0, 'running', ?, ?, ?)",
      )
      .run(row.overlay_hash, row.id, row.kind);
    return Number(result.lastInsertRowid);
  } catch {
    throw new BeetsJobStateError("Another Beets job is running; wait for it to finish.");
  }
}

type MaintenanceRunOptions = {
  settings: Parameters<typeof runBeetsJob>[2]["settings"];
  overlayPath: string;
  overlayPathForBeets: string;
  logPath: string;
  plugins: readonly string[];
  spawnFn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
};

/** Run each available maintenance step in order and stop at the first failure. */
async function runMaintenanceJob(
  location: BeetLocation,
  job: BeetsJob,
  options: MaintenanceRunOptions,
) {
  const steps = maintenanceStepKinds(job).filter((kind) => {
    const plugin = BEETS_JOBS[kind].plugin;
    return !plugin || options.plugins.includes(plugin);
  });
  const results: { kind: BeetsJobKind; status: string; exitCode: number | null }[] = [];
  let last: { exitCode: number | null; tail: string[] } = { exitCode: 0, tail: [] };
  for (const kind of steps) {
    const result = await runBeetsJob(
      location,
      { ...job, kind },
      {
        settings: options.settings,
        overlayPath: options.overlayPath,
        overlayPathForBeets: options.overlayPathForBeets,
        logPath: options.logPath,
        spawnFn: options.spawnFn,
        env: options.env,
      },
    );
    results.push({ kind, status: result.status, exitCode: result.exitCode });
    last = result;
    if (result.status !== "ok") break;
  }
  const ok = results.length > 0 && results.every((entry) => entry.status === "ok");
  return {
    status: ok ? ("ok" as const) : ("failed" as const),
    exitCode: last.exitCode,
    logPath: options.logPath,
    tail: [
      `steps: ${results.map((entry) => `${entry.kind}=${entry.status}`).join(", ")}`,
      ...last.tail,
    ],
    argv: [] as string[],
  };
}

/**
 * Approve and run exactly the previewed job. Refuses when the preview is not
 * the latest state: overlay settings changed, or (query jobs) the set of items
 * the job would touch changed. Returns once the run started; `done` settles
 * when Beets exits.
 */
export async function approveBeetsJob(
  forkDb: Database.Database,
  approval: { jobId: number; hash: string },
  deps: BeetsJobDeps,
) {
  const row = forkDb
    .prepare<[number], JobRow>("SELECT * FROM fork_beets_jobs WHERE id = ?")
    .get(approval.jobId);
  if (!row) throw new BeetsJobStateError("Unknown Beets job preview.", 404);
  if (row.status !== "previewed")
    throw new BeetsJobStateError(`This preview is already ${row.status}.`);
  if (row.preview_hash !== approval.hash)
    throw new BeetsJobStateError("The approval doesn't match this preview.");
  const job = parseBeetsJob(JSON.parse(row.job_json));
  const { overlay } = buildJobOverlay(forkDb, deps);
  const file = writeOverlayFile(overlayDir(deps.dataDir), overlay);
  const markStale = () =>
    forkDb
      .prepare("UPDATE fork_beets_jobs SET status = 'stale', updated_at = unixepoch() WHERE id = ?")
      .run(row.id);
  if (file.hash !== row.overlay_hash) {
    markStale();
    throw new BeetsJobStateError(
      "Provider or step settings changed since the preview. Preview again.",
    );
  }
  if (!BEETS_JOBS[job.kind].pretend) {
    const fresh = await computePreview(forkDb, job, deps, {
      path: file.path,
      plugins: overlay.plugins ?? [],
    });
    const freshHash = createHash("sha256")
      .update(JSON.stringify(job))
      .update(file.hash)
      .update(fresh.outputHash)
      .digest("hex");
    if (freshHash !== row.preview_hash) {
      markStale();
      throw new BeetsJobStateError(
        "The items this job would touch changed since the preview. Preview again.",
      );
    }
  }
  const location = requireRunnable(job, deps, overlay.plugins ?? []);
  const beetsOverlayPath = overlayForBeets(forkDb, file.path);
  const runId = startRun(forkDb, row);
  const logPath = logPathFor(deps.dataDir, `run-${runId}`);
  forkDb
    .prepare(
      "UPDATE fork_beets_jobs SET status = 'running', run_id = ?, updated_at = unixepoch() WHERE id = ?",
    )
    .run(runId, row.id);
  forkDb.prepare("UPDATE fork_beets_runs SET log_path = ? WHERE id = ?").run(logPath, runId);
  const { connector } = readBeetsSource(forkDb).settings;
  const runOptions = {
    settings: connector,
    overlayPath: file.path,
    overlayPathForBeets: beetsOverlayPath,
    logPath,
    spawnFn: deps.spawnFn,
    env: deps.env,
  };
  const started =
    job.kind === "maintenance"
      ? runMaintenanceJob(location, job, { ...runOptions, plugins: overlay.plugins ?? [] })
      : runBeetsJob(location, { ...job, dryRun: false }, runOptions);
  const done = started
    .catch((error: unknown) => ({
      // Never leave a run "running" (it would block every later job).
      status: "failed" as const,
      exitCode: null,
      logPath,
      tail: [error instanceof Error ? error.message : String(error)],
      argv: [],
    }))
    .then((result) => {
      const status = result.status === "ok" ? "ok" : "failed";
      forkDb
        .prepare(
          "UPDATE fork_beets_runs SET status = ?, finished_at = unixepoch(), summary_json = ? WHERE id = ?",
        )
        .run(
          status,
          JSON.stringify({ exitCode: result.exitCode, tail: result.tail.slice(-20) }),
          runId,
        );
      forkDb
        .prepare("UPDATE fork_beets_jobs SET status = ?, updated_at = unixepoch() WHERE id = ?")
        .run(status === "ok" ? "done" : "failed", row.id);
      return { runId, ...result };
    });
  return { runId, logPath, done };
}

export function discardBeetsJob(forkDb: Database.Database, jobId: number) {
  const changes = forkDb
    .prepare(
      "UPDATE fork_beets_jobs SET status = 'discarded', updated_at = unixepoch() WHERE id = ? AND status = 'previewed'",
    )
    .run(jobId).changes;
  if (!changes) throw new BeetsJobStateError("Only a pending preview can be discarded.");
}

export function recentBeetsJobs(forkDb: Database.Database, limit = 20) {
  return forkDb
    .prepare<
      [number],
      JobRow & {
        run_status: string | null;
        log_path: string | null;
        summary_json: string | null;
        finished_at: number | null;
      }
    >(
      `SELECT j.*, r.status AS run_status, r.log_path, r.summary_json, r.finished_at
       FROM fork_beets_jobs j LEFT JOIN fork_beets_runs r ON r.id = j.run_id
       ORDER BY j.id DESC LIMIT ?`,
    )
    .all(limit)
    .map((row) => {
      const preview: unknown = JSON.parse(row.preview_json);
      const summary: unknown = row.summary_json ? JSON.parse(row.summary_json) : null;
      return {
        id: row.id,
        kind: row.kind,
        status: row.status,
        hash: row.preview_hash,
        runId: row.run_id,
        runStatus: row.run_status,
        logPath: row.log_path,
        finishedAt: row.finished_at,
        createdAt: row.created_at,
        preview: isRecord(preview) ? preview : {},
        summary: isRecord(summary) ? summary : null,
      };
    });
}

/** Tail of a run's log (secrets were already masked when written). */
export function beetsRunLog(forkDb: Database.Database, runId: number) {
  const row = forkDb
    .prepare<[number], { log_path: string | null }>(
      "SELECT log_path FROM fork_beets_runs WHERE id = ?",
    )
    .get(runId);
  if (!row?.log_path) throw new BeetsJobStateError("No log for this run.", 404);
  return readLogTail(row.log_path, 400);
}
