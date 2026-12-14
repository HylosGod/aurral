// Guarded row edits on aurral.db for fork change runs. Only the tables and
// columns listed here can be touched. Every update checks the row still holds
// the values the preview saw (optimistic check); revert checks it still holds
// what apply wrote, and skips (and logs) rows someone changed since.

import type Database from "better-sqlite3";
import type { ChangeItem } from "./runStore.ts";

const UPDATABLE: Record<string, readonly string[]> = {
  library_tracks: ["mbid", "artist_mbid", "identity_key", "monitored"],
  library_albums: ["mbid", "release_group_mbid", "identity_key"],
  library_artists: ["mbid", "identity_key"],
  library_media_files: ["path"],
};

/** Tables whose whole rows may be removed and restored (by composite key). */
const ROW_TABLES: Record<string, readonly string[]> = {
  playlist_tracks: ["playlist_id", "membership_id"],
};

export type ColumnValues = Record<string, string | number | null>;

export type UpdateItem = ChangeItem & {
  action: "update";
  before: ColumnValues;
  after: ColumnValues;
};

export type DeleteRowItem = ChangeItem & {
  action: "deleteRow";
  before: ColumnValues;
  after: null;
};

const isValues = (value: unknown): value is ColumnValues =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function checkColumns(table: string, columns: readonly string[]) {
  const allowed = UPDATABLE[table];
  if (!allowed) throw new Error(`Refusing to edit ${table}.`);
  const bad = columns.find((column) => !allowed.includes(column));
  if (bad) throw new Error(`Refusing to edit ${table}.${bad}.`);
}

function currentValues(
  db: Database.Database,
  table: string,
  id: string,
  columns: readonly string[],
) {
  checkColumns(table, columns);
  return db
    .prepare<[string], ColumnValues>(`SELECT ${columns.join(", ")} FROM ${table} WHERE id = ?`)
    .get(id);
}

const same = (a: ColumnValues | undefined, b: ColumnValues) =>
  a !== undefined && Object.keys(b).every((key) => (a[key] ?? null) === (b[key] ?? null));

/** Set `values` on the row when it still matches `expected`. Returns false when it doesn't. */
export function guardedUpdate(
  db: Database.Database,
  table: string,
  id: string,
  expected: ColumnValues,
  values: ColumnValues,
) {
  const columns = Object.keys(values);
  if (columns.length === 0) return true;
  if (!same(currentValues(db, table, id, Object.keys(expected)), expected)) return false;
  checkColumns(table, columns);
  db.prepare(
    `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
  ).run(...columns.map((column) => values[column] ?? null), id);
  return true;
}

function rowKey(table: string) {
  const key = ROW_TABLES[table];
  if (!key) throw new Error(`Refusing to remove rows from ${table}.`);
  return key;
}

export function readRows(db: Database.Database, table: string, where: string, params: unknown[]) {
  rowKey(table);
  return db
    .prepare<unknown[], ColumnValues>(`SELECT * FROM ${table} WHERE ${where}`)
    .all(...params);
}

export function deleteRow(db: Database.Database, table: string, row: ColumnValues) {
  const key = rowKey(table);
  return (
    db
      .prepare(`DELETE FROM ${table} WHERE ${key.map((column) => `${column} = ?`).join(" AND ")}`)
      .run(...key.map((column) => row[column] ?? null)).changes > 0
  );
}

export function restoreRow(db: Database.Database, table: string, row: ColumnValues) {
  rowKey(table);
  const tableColumns = new Set(
    db
      .prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((column) => column.name),
  );
  const columns = Object.keys(row).filter((column) => tableColumns.has(column));
  return (
    db
      .prepare(
        `INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      )
      .run(...columns.map((column) => row[column] ?? null)).changes > 0
  );
}

export const rowTargetId = (table: string, row: ColumnValues) =>
  rowKey(table)
    .map((column) => String(row[column] ?? ""))
    .join(":");

/** Apply items in order inside one transaction; throws (rolling back) when a row moved on. */
export function applyItems(db: Database.Database, items: readonly ChangeItem[]) {
  db.transaction(() => {
    for (const item of items) {
      if (item.action === "update" && isValues(item.before) && isValues(item.after)) {
        if (!guardedUpdate(db, item.target, item.targetId, item.before, item.after))
          throw new StaleRowError(item.target, item.targetId);
      } else if (item.action === "deleteRow" && isValues(item.before)) {
        deleteRow(db, item.target, item.before);
      } else if (item.action !== "note") {
        throw new Error(`Unknown change item ${item.action}.`);
      }
    }
  })();
}

/** Undo items in reverse order; rows changed since apply are skipped and reported. */
export function revertItems(db: Database.Database, items: readonly ChangeItem[]) {
  const skipped: string[] = [];
  let restored = 0;
  db.transaction(() => {
    for (const item of [...items].reverse()) {
      if (item.action === "update" && isValues(item.before) && isValues(item.after)) {
        if (guardedUpdate(db, item.target, item.targetId, item.after, item.before)) restored += 1;
        else skipped.push(`${item.target} ${item.targetId} changed since apply; left as is`);
      } else if (item.action === "deleteRow" && isValues(item.before)) {
        if (restoreRow(db, item.target, item.before)) restored += 1;
        else skipped.push(`${item.target} ${item.targetId} already exists; left as is`);
      }
    }
  })();
  return { restored, skipped };
}

export class StaleRowError extends Error {
  constructor(table: string, id: string) {
    super(`${table} row ${id} changed since the preview. Preview again.`);
    this.name = "StaleRowError";
  }
}
