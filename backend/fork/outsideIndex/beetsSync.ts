// Beets library sync: read Beets' library.db read-only, diff it against the
// outside index in fork.db, show a preview, and apply only a previewed plan.
//
// Apply writes fork.db only (fork_outside_index_entries, identified flags).
// Pushing corrected IDs into Aurral's own library tables is a separate,
// separately approved step: outsideIndex/idCorrection.ts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  mapPath,
  planOutsideIndexSync,
  readBeetsLibraryDb,
  readBeetsLibraryViaCli,
  type BeetsDiscovery,
  type ExecFn,
  type LibraryReadResult,
  type SyncPlan,
} from "../beets/index.ts";
import {
  BEETS_SOURCE_ID,
  applyPlanToIndex,
  listEntries,
  readBeetsSource,
  recordRun,
  type BeetsSourceSettings,
} from "./store.ts";

export type BeetsSyncDeps = {
  discovery: BeetsDiscovery;
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  readDb?: (dbPath: string) => LibraryReadResult;
  now?: () => number;
};

/** Beets' default library: $BEETSDIR/library.db, else ~/.config/beets/library.db. */
export function defaultBeetsLibraryPath(env: NodeJS.ProcessEnv = process.env) {
  const dir = env.BEETSDIR?.trim() || path.join(os.homedir(), ".config", "beets");
  return path.join(dir, "library.db");
}

export function resolveBeetsLibraryPath(
  settings: BeetsSourceSettings,
  discovery: BeetsDiscovery,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (settings.libraryDbPath.trim()) return path.resolve(settings.libraryDbPath.trim());
  return discovery.libraryDbPath ?? defaultBeetsLibraryPath(env);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** library.db first (read-only, short reads); `beet export` / `beet ls` if that fails. */
export async function readBeetsLibrary(settings: BeetsSourceSettings, deps: BeetsSyncDeps) {
  const libraryPath = resolveBeetsLibraryPath(settings, deps.discovery, deps.env);
  const readDb = deps.readDb ?? ((dbPath: string) => readBeetsLibraryDb(dbPath));
  let dbError: string | null = null;
  if (fs.existsSync(libraryPath)) {
    try {
      return { libraryPath, result: readDb(libraryPath), dbError };
    } catch (error) {
      dbError = errorText(error);
    }
  } else {
    dbError = `Beets library not found at ${libraryPath}`;
  }
  const { location, probe } = deps.discovery;
  if (!location) throw new Error(`${dbError}; no \`beet\` found for the CLI fallback.`);
  const result = await readBeetsLibraryViaCli(location, settings.connector, probe?.plugins ?? [], {
    exec: deps.exec,
  });
  return { libraryPath, result, dbError };
}

async function computePlan(db: Database.Database, deps: BeetsSyncDeps) {
  const source = readBeetsSource(db);
  const { libraryPath, result, dbError } = await readBeetsLibrary(source.settings, deps);
  const items = result.items.map((item) => {
    // Beets stores item paths relative to its `directory`; Aurral's scanner and
    // outside index use absolute paths. Resolve relative paths against Beets'
    // music directory (when known) before applying explicit path mappings.
    const absolute =
      path.isAbsolute(item.path) || !deps.discovery.musicDirectory
        ? item.path
        : path.join(deps.discovery.musicDirectory, item.path);
    return { ...item, path: mapPath(absolute, source.settings.pathMappings) };
  });
  const plan = planOutsideIndexSync(listEntries(db, BEETS_SOURCE_ID), items);
  return { source, plan, libraryPath, readVia: result.via, skipped: result.skipped, dbError };
}

const SAMPLE = 25;

export function samplePlan(plan: SyncPlan) {
  return {
    adds: plan.adds.slice(0, SAMPLE).map((item) => ({
      path: item.path,
      title: item.title,
      artist: item.artist,
      identified: item.identified,
    })),
    changes: plan.changes.slice(0, SAMPLE).map((entry) => ({
      path: entry.path,
      fromPath: entry.fromPath,
      fields: entry.fields,
      becomesIdentified: entry.becomesIdentified,
      recordingMbid: { before: entry.before.recordingMbid, after: entry.after.recordingMbid },
    })),
    removes: plan.removes.slice(0, SAMPLE).map((item) => ({ path: item.path, title: item.title })),
  };
}

const nowSeconds = (deps: BeetsSyncDeps) => Math.floor((deps.now ?? Date.now)() / 1000);

/** Read Beets and record a preview (summary + sample + plan hash). Writes no entries. */
export async function previewBeetsSync(db: Database.Database, deps: BeetsSyncDeps) {
  const startedAt = nowSeconds(deps);
  try {
    const { plan, libraryPath, readVia, skipped, dbError } = await computePlan(db, deps);
    const summary = { ...plan.summary, skipped, libraryPath, dbError };
    const sample = samplePlan(plan);
    const runId = recordRun(db, {
      sourceId: BEETS_SOURCE_ID,
      mode: "preview",
      status: "ok",
      startedAt,
      planHash: plan.hash,
      readVia,
      summary,
      sample,
    });
    return { runId, hash: plan.hash, readVia, summary, sample };
  } catch (error) {
    recordRun(db, {
      sourceId: BEETS_SOURCE_ID,
      mode: "preview",
      status: "failed",
      startedAt,
      error: errorText(error),
    });
    throw error;
  }
}

export class StalePreviewError extends Error {
  constructor() {
    super("The Beets library changed since the preview. Preview again before applying.");
    this.name = "StalePreviewError";
  }
}

/**
 * Apply exactly what was previewed: re-read Beets, recompute the plan, and
 * refuse unless its hash matches the approved preview.
 */
export async function applyBeetsSync(
  db: Database.Database,
  previewHash: string,
  deps: BeetsSyncDeps,
) {
  const startedAt = nowSeconds(deps);
  const { source, plan, readVia, skipped } = await computePlan(db, deps);
  if (!source.enabled) throw new Error("The Beets outside index is switched off.");
  if (plan.hash !== previewHash) {
    recordRun(db, {
      sourceId: BEETS_SOURCE_ID,
      mode: "apply",
      status: "stale",
      startedAt,
      planHash: plan.hash,
      readVia,
    });
    throw new StalePreviewError();
  }
  const touched = applyPlanToIndex(db, BEETS_SOURCE_ID, plan);
  const summary = { ...plan.summary, skipped, touched };
  const runId = recordRun(db, {
    sourceId: BEETS_SOURCE_ID,
    mode: "apply",
    status: "ok",
    startedAt,
    planHash: plan.hash,
    readVia,
    summary,
  });
  return { runId, summary };
}
