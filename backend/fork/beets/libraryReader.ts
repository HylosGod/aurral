// Reads the user's Beets library (library.db) READ-ONLY.
//
// Primary path: node:sqlite opened with readOnly + query_only, in short batches
// (each SELECT is its own tiny read, keyed by id), so a Beets write is never
// blocked for long and Aurral can never write the file.
// Fallback: `beet export -f jsonlines` (when the export plugin is loaded) or
// `beet ls -f <format>`, both read-only and both run through runner.ts.
//
// Self-contained: Node built-ins and sibling files only.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { BeetLocation, BeetsConnectorSettings } from "./beetsConnector.ts";
import { runReadOnlyBeet, type ExecFn } from "./runner.ts";

/** One Beets item, normalized. Empty Beets strings become null. */
export type BeetsItem = {
  sourceItemId: string;
  path: string;
  title: string | null;
  artist: string | null;
  artistCredit: string | null;
  albumArtist: string | null;
  album: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  durationMs: number | null;
  recordingMbid: string | null;
  releaseMbid: string | null;
  releaseTrackMbid: string | null;
  releaseGroupMbid: string | null;
  artistMbid: string | null;
  albumArtistMbid: string | null;
  dataSource: string | null;
  /** Beets matched this item (has a recording ID or a data source). */
  identified: boolean;
  /**
   * Item-level extras: flexible attributes (item_attributes, e.g. deezer
   * track ids, explicit flags a plugin stored) plus a few extra item columns
   * (isrc, genre, trackdisambig, comments...). Keys sorted, values capped.
   */
  flex: Record<string, string>;
  /** Album-level fields: albums columns (albumtype, label, albumdisambig...) + album_attributes (e.g. discogs_albumid). */
  albumFields: Record<string, string>;
};

/** Item columns copied into `flex` when present (not part of the core field set). */
export const BEETS_EXTRA_ITEM_FIELDS: readonly string[] = [
  "isrc",
  "genre",
  "trackdisambig",
  "comments",
  "albumtype",
  "albumdisambig",
  "label",
  "catalognum",
  "country",
  "media",
  "mb_workid",
  "artists",
  "mb_artistids",
  "album_id",
];

/** Album columns copied into `albumFields` when present. */
export const BEETS_ALBUM_FIELDS: readonly string[] = [
  "albumtype",
  "albumtypes",
  "albumstatus",
  "albumdisambig",
  "releasegroupdisambig",
  "label",
  "catalognum",
  "country",
  "original_year",
  "comp",
  "mb_albumid",
  "mb_releasegroupid",
  "discogs_albumid",
  "genre",
];

const MAX_EXTRA_KEYS = 60;
const MAX_EXTRA_VALUE = 500;

/** Stable, capped string record (sorted keys, empty values dropped). */
export function cleanRecord(raw: Record<string, unknown>): Record<string, string> {
  const entries = Object.entries(raw)
    .flatMap(([key, value]): [string, string][] => {
      const valueText = text(value);
      return valueText && /^[A-Za-z0-9_.:-]{1,64}$/.test(key)
        ? [[key, valueText.slice(0, MAX_EXTRA_VALUE)]]
        : [];
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, MAX_EXTRA_KEYS);
  return Object.fromEntries(entries);
}

// Beets field name -> BeetsItem key.
const FIELDS = [
  ["id", "sourceItemId"],
  ["path", "path"],
  ["title", "title"],
  ["artist", "artist"],
  ["artist_credit", "artistCredit"],
  ["albumartist", "albumArtist"],
  ["album", "album"],
  ["track", "trackNumber"],
  ["disc", "discNumber"],
  ["year", "year"],
  ["length", "durationMs"],
  ["mb_trackid", "recordingMbid"],
  ["mb_albumid", "releaseMbid"],
  ["mb_releasetrackid", "releaseTrackMbid"],
  ["mb_releasegroupid", "releaseGroupMbid"],
  ["mb_artistid", "artistMbid"],
  ["mb_albumartistid", "albumArtistMbid"],
  ["data_source", "dataSource"],
] as const;

export const BEETS_ITEM_FIELDS: readonly string[] = FIELDS.map(([field]) => field);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8") || null;
  const result = typeof value === "string" ? value.trim() : String(value);
  return result === "" ? null : result;
}

function integer(value: unknown): number | null {
  const raw = text(value);
  if (raw === null) return null;
  const number = Number.parseInt(raw, 10);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Seconds as a number, or Beets' formatted "M:SS" / "H:MM:SS", to milliseconds. */
export function parseBeetsDuration(value: unknown): number | null {
  const raw = text(value);
  if (raw === null) return null;
  if (raw.includes(":")) {
    const seconds = raw
      .split(":")
      .map(Number)
      .reduce((total, part) => total * 60 + part, 0);
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}

/** Normalize a raw Beets row (keys are Beets field names). Null when it has no path. */
export function normalizeBeetsRow(row: Record<string, unknown>): BeetsItem | null {
  const path = text(row.path);
  if (!path) return null;
  const item: BeetsItem = {
    sourceItemId: text(row.id) ?? path,
    path,
    title: text(row.title),
    artist: text(row.artist),
    artistCredit: text(row.artist_credit),
    albumArtist: text(row.albumartist),
    album: text(row.album),
    trackNumber: integer(row.track),
    discNumber: integer(row.disc),
    year: integer(row.year),
    durationMs: parseBeetsDuration(row.length),
    recordingMbid: text(row.mb_trackid),
    releaseMbid: text(row.mb_albumid),
    releaseTrackMbid: text(row.mb_releasetrackid),
    releaseGroupMbid: text(row.mb_releasegroupid),
    artistMbid: text(row.mb_artistid),
    albumArtistMbid: text(row.mb_albumartistid),
    dataSource: text(row.data_source),
    identified: false,
    flex: cleanRecord({
      ...Object.fromEntries(BEETS_EXTRA_ITEM_FIELDS.map((field) => [field, row[field]])),
      ...(isRecord(row.flex) && row.flex),
    }),
    albumFields: cleanRecord(isRecord(row.album_fields) ? row.album_fields : {}),
  };
  item.identified = Boolean(item.recordingMbid || item.dataSource);
  return item;
}

export type LibraryReadResult = {
  items: BeetsItem[];
  skipped: number;
  via: "sqlite" | "export" | "ls";
};

type Extras = (
  fromId: number,
  toId: number,
  albumIds: number[],
) => {
  flex: Map<number, Record<string, string>>;
  albums: Map<number, Record<string, string>>;
};

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(
    db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function columnsOf(db: DatabaseSync, table: string) {
  return new Set(
    db
      .prepare(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((row) => text(row.name)),
  );
}

function groupAttributes(rows: Record<string, unknown>[]) {
  const grouped = new Map<number, Record<string, string>>();
  for (const row of rows) {
    const id = Number(row.entity_id);
    const key = text(row.key);
    const value = text(row.value);
    if (!key || value === null) continue;
    const record = grouped.get(id) ?? {};
    record[key] = value;
    grouped.set(id, record);
  }
  return grouped;
}

/**
 * Beets 2.x keeps `data_source` and every plugin-added field (deezer/bandcamp
 * ids, discogs_albumid, ...) as flexible attributes in item_attributes /
 * album_attributes, not as columns. Read them per batch, plus album rows.
 */
function extrasReader(db: DatabaseSync): Extras {
  const itemFlex = tableExists(db, "item_attributes")
    ? db.prepare(
        "SELECT entity_id, key, value FROM item_attributes WHERE entity_id > ? AND entity_id <= ?",
      )
    : null;
  const albumColumns = tableExists(db, "albums")
    ? columnsOf(db, "albums")
    : new Set<string | null>();
  const albumSelect = BEETS_ALBUM_FIELDS.filter((field) => albumColumns.has(field));
  const albumRows = albumColumns.has("id")
    ? db.prepare(
        `SELECT id${albumSelect.map((field) => `, ${quoteIdent(field)}`).join("")} FROM albums WHERE id IN (SELECT value FROM json_each(?))`,
      )
    : null;
  const albumFlex = tableExists(db, "album_attributes")
    ? db.prepare(
        "SELECT entity_id, key, value FROM album_attributes WHERE entity_id IN (SELECT value FROM json_each(?))",
      )
    : null;
  return (fromId, toId, albumIds) => {
    const flex = groupAttributes(itemFlex?.all(fromId, toId) ?? []);
    const albums = new Map<number, Record<string, string>>();
    if (albumIds.length && albumRows) {
      const ids = JSON.stringify(albumIds);
      const attributes = groupAttributes(albumFlex?.all(ids) ?? []);
      for (const row of albumRows.all(ids)) {
        const id = Number(row.id);
        const { id: _id, ...fields } = row;
        albums.set(id, { ...cleanRecord(fields), ...attributes.get(id) });
      }
    }
    return { flex, albums };
  };
}

function readInBatches(statement: StatementSync, batchSize: number, extras: Extras) {
  const items: BeetsItem[] = [];
  let skipped = 0;
  let lastId = 0;
  for (;;) {
    const rows = statement.all(lastId, batchSize);
    const batchEnd = Number(rows.at(-1)?.id ?? lastId);
    const albumIds = [
      ...new Set(
        rows.map((row) => Number(row.album_id)).filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    const { flex, albums } = extras(lastId, batchEnd, albumIds);
    for (const row of rows) {
      const itemFlex = flex.get(Number(row.id)) ?? {};
      const item = normalizeBeetsRow({
        ...row,
        data_source: row.data_source ?? itemFlex.data_source,
        flex: itemFlex,
        album_fields: albums.get(Number(row.album_id)) ?? {},
      });
      if (item) items.push(item);
      else skipped += 1;
    }
    lastId = batchEnd;
    if (rows.length < batchSize) break;
  }
  return { items, skipped };
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Read every item from a Beets library.db, read-only, in short id-keyed batches.
 * Columns missing in older/newer Beets schemas are simply skipped.
 */
export function readBeetsLibraryDb(
  dbPath: string,
  { batchSize = 2000, timeoutMs = 2000 }: { batchSize?: number; timeoutMs?: number } = {},
): LibraryReadResult {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
  try {
    db.exec("PRAGMA query_only = ON");
    const columns = columnsOf(db, "items");
    if (!columns.has("id") || !columns.has("path")) {
      throw new Error("This file doesn't look like a Beets library (no items table).");
    }
    const selected = [...BEETS_ITEM_FIELDS, ...BEETS_EXTRA_ITEM_FIELDS].filter((field) =>
      columns.has(field),
    );
    const statement = db.prepare(
      `SELECT ${[...new Set(selected)].map(quoteIdent).join(", ")} FROM items WHERE id > ? ORDER BY id LIMIT ?`,
    );
    const { items, skipped } = readInBatches(statement, batchSize, extrasReader(db));
    return { items, skipped, via: "sqlite" };
  } finally {
    db.close();
  }
}

const UNIT = "\u001f";
export const BEET_LS_FORMAT = BEETS_ITEM_FIELDS.map((field) => `$${field}`).join(UNIT);

/** Parse `beet ls -f BEET_LS_FORMAT` output. */
export function parseBeetLsOutput(stdout: string) {
  const items: BeetsItem[] = [];
  let skipped = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const values = line.split(UNIT);
    if (values.length !== BEETS_ITEM_FIELDS.length) {
      skipped += 1;
      continue;
    }
    const row = Object.fromEntries(BEETS_ITEM_FIELDS.map((field, index) => [field, values[index]]));
    const item = normalizeBeetsRow(row);
    if (item) items.push(item);
    else skipped += 1;
  }
  return { items, skipped };
}

/** Parse `beet export -f jsonlines` output. */
export function parseBeetExportJsonLines(stdout: string) {
  const items: BeetsItem[] = [];
  let skipped = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const item = isRecord(parsed) ? normalizeBeetsRow(parsed) : null;
      if (item) items.push(item);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { items, skipped };
}

/** Fallback when library.db can't be read directly: read-only `beet export` or `beet ls`. */
export async function readBeetsLibraryViaCli(
  location: BeetLocation,
  settings: BeetsConnectorSettings,
  loadedPlugins: readonly string[],
  { exec, timeoutMs = 300_000 }: { exec?: ExecFn; timeoutMs?: number } = {},
): Promise<LibraryReadResult> {
  const maxBuffer = 512 * 1024 ** 2;
  if (loadedPlugins.includes("export")) {
    const args = [
      "export",
      "-f",
      "jsonlines",
      "-i",
      [...BEETS_ITEM_FIELDS, ...BEETS_EXTRA_ITEM_FIELDS].join(","),
    ];
    const { stdout } = await runReadOnlyBeet(location, args, {
      settings,
      exec,
      timeoutMs,
      maxBuffer,
    });
    return { ...parseBeetExportJsonLines(stdout), via: "export" };
  }
  const { stdout } = await runReadOnlyBeet(location, ["ls", "-f", BEET_LS_FORMAT], {
    settings,
    exec,
    timeoutMs,
    maxBuffer,
  });
  return { ...parseBeetLsOutput(stdout), via: "ls" };
}
