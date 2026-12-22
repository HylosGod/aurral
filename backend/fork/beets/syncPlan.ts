// Pure diff between what the outside index already holds (fork.db) and a fresh
// read of the Beets library. Produces the preview the user approves before
// anything is applied. Matching: by file path first, then by recording MBID
// (so a file Beets renamed or moved updates the existing entry instead of
// becoming a remove + add).
//
// Self-contained: Node built-ins and sibling files only.

import { createHash } from "node:crypto";
import type { BeetsItem } from "./libraryReader.ts";

export type PathMapping = { from: string; to: string };

/** Rewrite a Beets path into the path Aurral sees (e.g. host /mnt/music -> container /music). */
export function mapPath(itemPath: string, mappings: readonly PathMapping[]) {
  const match = [...mappings]
    .filter(
      ({ from }) =>
        from && (itemPath === from || itemPath.startsWith(from.endsWith("/") ? from : `${from}/`)),
    )
    .sort((a, b) => b.from.length - a.from.length)[0];
  return match
    ? match.to.replace(/\/$/, "") + itemPath.slice(match.from.replace(/\/$/, "").length)
    : itemPath;
}

export type SyncChange = {
  path: string;
  /** Set when the entry was matched by recording MBID at a different (old) path. */
  fromPath: string | null;
  before: BeetsItem;
  after: BeetsItem;
  fields: string[];
  becomesIdentified: boolean;
};

export type SyncSummary = {
  adds: number;
  changes: number;
  moves: number;
  removes: number;
  unchanged: number;
  newlyIdentified: number;
  identifiedTotal: number;
  duplicatePaths: number;
};

export type SyncPlan = {
  adds: BeetsItem[];
  changes: SyncChange[];
  removes: BeetsItem[];
  summary: SyncSummary;
  /** Stable hash of the operations; apply refuses if a fresh plan's hash differs. */
  hash: string;
};

const COMPARED_FIELDS = [
  "sourceItemId",
  "title",
  "artist",
  "artistCredit",
  "albumArtist",
  "album",
  "trackNumber",
  "discNumber",
  "year",
  "durationMs",
  "recordingMbid",
  "releaseMbid",
  "releaseTrackMbid",
  "releaseGroupMbid",
  "artistMbid",
  "albumArtistMbid",
  "dataSource",
  "identified",
] as const satisfies readonly (keyof BeetsItem)[];

const RECORD_FIELDS = ["flex", "albumFields"] as const satisfies readonly (keyof BeetsItem)[];

export function changedFields(before: BeetsItem, after: BeetsItem) {
  const fields: string[] = COMPARED_FIELDS.filter((field) => before[field] !== after[field]);
  for (const field of RECORD_FIELDS) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) fields.push(field);
  }
  if (before.path !== after.path) fields.unshift("path");
  return fields;
}

function uniqueByRecording(items: Iterable<BeetsItem>) {
  const counts = new Map<string, number>();
  const byRecording = new Map<string, BeetsItem>();
  for (const item of items) {
    if (!item.recordingMbid) continue;
    counts.set(item.recordingMbid, (counts.get(item.recordingMbid) ?? 0) + 1);
    byRecording.set(item.recordingMbid, item);
  }
  for (const [mbid, count] of counts) if (count > 1) byRecording.delete(mbid);
  return byRecording;
}

function dedupeByPath(items: readonly BeetsItem[]) {
  const byPath = new Map<string, BeetsItem>();
  for (const item of items) byPath.set(item.path, item);
  return { byPath, duplicates: items.length - byPath.size };
}

function change(before: BeetsItem, after: BeetsItem, fromPath: string | null): SyncChange | null {
  const fields = changedFields(before, after);
  if (fields.length === 0) return null;
  return {
    path: after.path,
    fromPath,
    before,
    after,
    fields,
    becomesIdentified: !before.identified && after.identified,
  };
}

function hashPlan(adds: BeetsItem[], changes: SyncChange[], removes: BeetsItem[]) {
  const hash = createHash("sha256");
  for (const item of adds) hash.update(`+${JSON.stringify(item)}\n`);
  for (const entry of changes)
    hash.update(`~${entry.fromPath ?? ""}>${JSON.stringify(entry.after)}\n`);
  for (const item of removes) hash.update(`-${item.path}\n`);
  return hash.digest("hex");
}

/** Diff `previous` (what fork.db holds) against `next` (fresh Beets read, paths already mapped). */
export function planOutsideIndexSync(
  previous: readonly BeetsItem[],
  next: readonly BeetsItem[],
): SyncPlan {
  const before = dedupeByPath(previous).byPath;
  const { byPath: after, duplicates } = dedupeByPath(next);
  const changes: SyncChange[] = [];
  const unmatchedNew: BeetsItem[] = [];
  let unchanged = 0;

  for (const [itemPath, item] of after) {
    const old = before.get(itemPath);
    if (!old) {
      unmatchedNew.push(item);
      continue;
    }
    const diff = change(old, item, null);
    if (diff) changes.push(diff);
    else unchanged += 1;
  }

  const goneOld = [...before.values()].filter((item) => !after.has(item.path));
  const goneByRecording = uniqueByRecording(goneOld);
  const newByRecording = uniqueByRecording(unmatchedNew);
  const moved = new Set<string>();
  const adds: BeetsItem[] = [];
  for (const item of unmatchedNew) {
    const old =
      item.recordingMbid && newByRecording.has(item.recordingMbid)
        ? goneByRecording.get(item.recordingMbid)
        : undefined;
    if (!old) {
      adds.push(item);
      continue;
    }
    moved.add(old.path);
    const diff = change(old, item, old.path);
    if (diff) changes.push(diff);
  }
  const removes = goneOld.filter((item) => !moved.has(item.path));

  adds.sort((a, b) => a.path.localeCompare(b.path));
  changes.sort((a, b) => a.path.localeCompare(b.path));
  removes.sort((a, b) => a.path.localeCompare(b.path));
  const summary: SyncSummary = {
    adds: adds.length,
    changes: changes.length,
    moves: moved.size,
    removes: removes.length,
    unchanged,
    newlyIdentified:
      adds.filter((item) => item.identified).length +
      changes.filter((entry) => entry.becomesIdentified).length,
    identifiedTotal: [...after.values()].filter((item) => item.identified).length,
    duplicatePaths: duplicates,
  };
  return { adds, changes, removes, summary, hash: hashPlan(adds, changes, removes) };
}
