// Builds a throwaway Beets-shaped library.db in a temp dir (never a real one).
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type FixtureItem = {
  id: number;
  path: string;
  title: string;
  artist: string;
  album: string;
  track?: number;
  length?: number;
  mb_trackid?: string;
  mb_albumid?: string;
  data_source?: string;
};

export function makeTempDir(prefix = "fork-beets-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Beets 2.15-style: no data_source column; it lives in item_attributes. */
export function writeBeetsLibrary(
  dbPath: string,
  items: FixtureItem[],
  { flexDataSource = false } = {},
) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE IF EXISTS items;
    CREATE TABLE items (
      id INTEGER PRIMARY KEY, path BLOB NOT NULL, album_id INTEGER, title TEXT, artist TEXT,
      artist_credit TEXT, albumartist TEXT, album TEXT, track INTEGER, disc INTEGER, year INTEGER,
      length REAL, mb_trackid TEXT, mb_albumid TEXT, mb_releasetrackid TEXT, mb_releasegroupid TEXT,
      mb_artistid TEXT, mb_albumartistid TEXT, ${flexDataSource ? "" : "data_source TEXT,"} mtime REAL, added REAL
    );
    CREATE TABLE IF NOT EXISTS item_attributes (id INTEGER PRIMARY KEY, entity_id INTEGER, key TEXT, value TEXT);
  `);
  db.exec("DELETE FROM item_attributes");
  const insert = db.prepare(
    `INSERT INTO items (id, path, title, artist, albumartist, album, track, disc, year, length,
       mb_trackid, mb_albumid${flexDataSource ? "" : ", data_source"})
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2020, ?, ?, ?${flexDataSource ? "" : ", ?"})`,
  );
  const flex = db.prepare(
    "INSERT INTO item_attributes (entity_id, key, value) VALUES (?, 'data_source', ?)",
  );
  for (const item of items) {
    insert.run(
      item.id,
      Buffer.from(item.path, "utf8"),
      item.title,
      item.artist,
      item.artist,
      item.album,
      item.track ?? 1,
      item.length ?? 180.5,
      item.mb_trackid ?? "",
      item.mb_albumid ?? "",
      ...(flexDataSource ? [] : [item.data_source ?? ""]),
    );
    if (flexDataSource && item.data_source) flex.run(item.id, item.data_source);
  }
  db.close();
}

/** A file that looks executable so detectBeetExecutable finds it. Tests inject exec; it never runs. */
export function fakeBeetExecutable(dir: string) {
  const file = join(dir, "beet");
  writeFileSync(file, "#!/bin/sh\nexit 1\n");
  chmodSync(file, 0o755);
  return file;
}
