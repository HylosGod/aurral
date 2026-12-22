// One-time path fix for library_media_files rows that still point at an old
// mount, e.g. /run/media/user/Music/... -> /mnt/music/... (7,694 rows on
// the user's install). Preview -> approve that exact preview -> apply -> revert.
// It only rewrites the path column; files are never touched. Rows whose new
// path is already taken (same source) are reported as conflicts and skipped.

import { createHash } from "node:crypto";
import fs from "node:fs";
import type Database from "better-sqlite3";
import { applyItems, revertItems } from "./rowOps.ts";
import {
  ChangeRunError,
  createChangeRun,
  loadChangeItems,
  logger,
  requireApprovablePreview,
  requireRevertable,
  saveChangeItems,
  setRunStatus,
  type ChangeItem,
} from "./runStore.ts";

export type PathFixOptions = { from: string; to: string; checkDisk: boolean };

export const DEFAULT_PATH_FIX: PathFixOptions = {
  from: "/run/media/user/Music",
  to: "/mnt/music",
  checkDisk: false,
};

const trimSlash = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);

export function parsePathFixOptions(value: unknown): PathFixOptions {
  const raw = typeof value === "object" && value !== null ? value : {};
  const from = "from" in raw && typeof raw.from === "string" ? trimSlash(raw.from.trim()) : "";
  const to = "to" in raw && typeof raw.to === "string" ? trimSlash(raw.to.trim()) : "";
  if (!from.startsWith("/") || !to.startsWith("/") || from === "/" || from === to)
    throw new ChangeRunError("Give two different absolute folders (from and to).");
  return { from, to, checkDisk: "checkDisk" in raw && raw.checkDisk === true };
}

type MediaRow = { id: number; source: string; path: string };

export function planPathFix(aurralDb: Database.Database, options: PathFixOptions) {
  const rows = aurralDb
    .prepare<[{ from: string }], MediaRow>(
      "SELECT id, source, path FROM library_media_files WHERE path = @from OR substr(path, 1, length(@from) + 1) = @from || '/' ORDER BY id",
    )
    .all({ from: options.from })
    .filter((row) => row.path === options.from || row.path.startsWith(`${options.from}/`));
  const taken = aurralDb.prepare<[string, string], { id: number }>(
    "SELECT id FROM library_media_files WHERE source = ? AND path = ?",
  );
  const items: ChangeItem[] = [];
  const conflicts: { id: number; path: string; newPath: string }[] = [];
  const planned = new Set<string>();
  let onDisk = 0;
  for (const row of rows) {
    const newPath = options.to + row.path.slice(options.from.length);
    const key = `${row.source}\0${newPath}`;
    if (taken.get(row.source, newPath) || planned.has(key)) {
      conflicts.push({ id: row.id, path: row.path, newPath });
      continue;
    }
    planned.add(key);
    if (options.checkDisk && fs.existsSync(newPath)) onDisk += 1;
    items.push({
      target: "library_media_files",
      targetId: String(row.id),
      action: "update",
      before: { path: row.path },
      after: { path: newPath },
    });
  }
  const hash = createHash("sha256");
  hash.update(JSON.stringify(options));
  for (const item of items) hash.update(`${item.targetId}:${JSON.stringify(item.after)}\n`);
  return {
    items,
    conflicts,
    summary: {
      matched: rows.length,
      changes: items.length,
      conflicts: conflicts.length,
      onDisk: options.checkDisk ? onDisk : null,
    },
    hash: hash.digest("hex"),
  };
}

export function previewPathFix(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  options: PathFixOptions,
) {
  const plan = planPathFix(aurralDb, options);
  const runId = createChangeRun(forkDb, "pathFix", {
    planHash: plan.hash,
    options,
    summary: plan.summary,
    sample: { items: plan.items.slice(0, 25), conflicts: plan.conflicts.slice(0, 25) },
  });
  return {
    runId,
    hash: plan.hash,
    summary: plan.summary,
    items: plan.items.slice(0, 25),
    conflicts: plan.conflicts.slice(0, 25),
  };
}

export function applyPathFix(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  approval: { runId: number; hash: string },
) {
  const run = requireApprovablePreview(forkDb, "pathFix", approval.runId, approval.hash);
  const plan = planPathFix(aurralDb, parsePathFixOptions(run.options));
  const log = logger();
  if (plan.hash !== run.planHash) {
    log.add("Library paths changed since the preview; nothing applied.");
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  try {
    applyItems(aurralDb, plan.items);
  } catch (error) {
    log.add(error instanceof Error ? error.message : String(error));
    setRunStatus(forkDb, run.id, "stale", { log: log.entries });
    return { status: "stale" as const, runId: run.id, log: log.entries };
  }
  saveChangeItems(forkDb, run.id, plan.items);
  log.add(`Rewrote ${plan.items.length} paths; skipped ${plan.conflicts.length} conflicts.`);
  setRunStatus(forkDb, run.id, "applied", { log: log.entries });
  return { status: "applied" as const, runId: run.id, summary: plan.summary, log: log.entries };
}

export function revertPathFix(
  forkDb: Database.Database,
  aurralDb: Database.Database,
  runId: number,
) {
  const run = requireRevertable(forkDb, "pathFix", runId);
  const result = revertItems(aurralDb, loadChangeItems(forkDb, run.id));
  const log = logger();
  log.add(`Restored ${result.restored} paths.`);
  result.skipped.forEach((message) => log.add(message));
  setRunStatus(forkDb, run.id, "reverted", { log: [...run.log, ...log.entries] });
  return { status: "reverted" as const, runId: run.id, ...result };
}
