// Lazily opened fork.db beside aurral.db. Opening is lazy so importing fork code
// never touches the data dir. Never point this at a live install in dev/tests
// (AGENTS.md rule 2); tests should pass an in-memory path.

import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { ensureDataDir } from "../../config/data-dir.ts";
import { FORK_MIGRATIONS } from "./migrations.ts";

let forkDb: Database.Database | null = null;

export function resolveForkDbPath() {
  return process.env.AURRAL_FORK_DB_PATH
    ? path.resolve(process.env.AURRAL_FORK_DB_PATH)
    : path.join(ensureDataDir(), "fork.db");
}

export function migrateForkDb(db: Database.Database) {
  const current = Number(db.pragma("user_version", { simple: true }) ?? 0);
  FORK_MIGRATIONS.slice(current).forEach((sql, index) => {
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${current + index + 1}`);
    })();
  });
}

export function getForkDb(dbPath = resolveForkDbPath()) {
  if (forkDb) return forkDb;
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrateForkDb(db);
  forkDb = db;
  return db;
}

/**
 * fork.db only when it already exists. Upstream wiring points (scans, Clean
 * up, playlist saves) use this so a stock install without fork data never gets
 * a fork.db created by a hook.
 */
export function peekForkDb() {
  if (forkDb) return forkDb;
  const dbPath = resolveForkDbPath();
  return fs.existsSync(dbPath) ? getForkDb(dbPath) : null;
}

export function closeForkDb() {
  forkDb?.close();
  forkDb = null;
}
