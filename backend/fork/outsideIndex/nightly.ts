// Nightly hook: inside the Beets schedule window (default 03:00-05:00 local),
// once per day, re-probe Beets and preview the library sync. It applies on its
// own only when the user turned on autoApply. One run at a time.

import type Database from "better-sqlite3";
import { isInRunWindow, type BeetsDiscovery } from "../beets/index.ts";
import { applyBeetsSync, previewBeetsSync } from "./beetsSync.ts";
import { BEETS_SOURCE_ID, readBeetsSource } from "./store.ts";

const sameLocalDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

function previewedToday(db: Database.Database, now: Date) {
  const row = db
    .prepare<[string], { started_at: number }>(
      "SELECT started_at FROM fork_outside_index_runs WHERE source_id = ? AND mode = 'preview' ORDER BY id DESC LIMIT 1",
    )
    .get(BEETS_SOURCE_ID);
  return row ? sameLocalDay(new Date(row.started_at * 1000), now) : false;
}

export type NightlyOutcome =
  | { ran: false; reason: "off" | "outsideWindow" | "alreadyRanToday" | "busy" }
  | { ran: true; previewHash: string; applied: boolean };

let running = false;

export async function runNightlyBeetsSync(
  db: Database.Database,
  now: Date,
  discover: () => Promise<BeetsDiscovery>,
): Promise<NightlyOutcome> {
  const source = readBeetsSource(db);
  if (!source.enabled) return { ran: false, reason: "off" };
  if (!isInRunWindow(source.settings.schedule, now)) return { ran: false, reason: "outsideWindow" };
  if (previewedToday(db, now)) return { ran: false, reason: "alreadyRanToday" };
  if (running) return { ran: false, reason: "busy" };
  running = true;
  try {
    const discovery = await discover();
    const deps = { discovery, now: () => now.getTime() };
    const preview = await previewBeetsSync(db, deps);
    if (!source.settings.autoApply) return { ran: true, previewHash: preview.hash, applied: false };
    await applyBeetsSync(db, preview.hash, deps);
    return { ran: true, previewHash: preview.hash, applied: true };
  } finally {
    running = false;
  }
}
