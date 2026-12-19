// One merged cache pool for metadata provider answers (fork.db).
//
// Each entry is keyed by what it describes and upserted in place on refresh -
// a refresh replaces the row, it never appends a second copy. Entries keep the
// provider refs that supplied them, so a later re-fetch can go straight to
// those providers instead of asking every provider again. The table is bounded:
// least-recently-used rows are evicted past the size cap, and entries older
// than the hard age limit are dropped, so the cache cannot grow without bound.

import type Database from "better-sqlite3";
import type { SourceRef } from "./types.ts";

/** 512 MB unless the caller says otherwise. */
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/** Entries never used for this long are dropped even under the cap. */
const HARD_AGE_MS = 90 * 24 * 3600 * 1000;

export type ProviderCacheEntry<T> = {
  value: T;
  sources: SourceRef[];
  fetchedAt: number;
  fresh: boolean;
};

type Row = {
  payload_json: string;
  sources_json: string;
  fetched_at: number;
};

const parseSources = (json: string): SourceRef[] => {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as { providerId?: unknown; externalId?: unknown; url?: unknown };
      const providerId = typeof record.providerId === "string" ? record.providerId : "";
      const externalId = typeof record.externalId === "string" ? record.externalId : "";
      if (!providerId || !externalId) return [];
      return [{ providerId, externalId, url: typeof record.url === "string" ? record.url : null }];
    });
  } catch {
    return [];
  }
};

export function readProviderCache<T>(
  db: Database.Database,
  kind: string,
  key: string,
  { ttlMs, now = Date.now() }: { ttlMs: number; now?: number },
): ProviderCacheEntry<T> | null {
  const row = db
    .prepare<[string, string], Row>(
      "SELECT payload_json, sources_json, fetched_at FROM fork_provider_cache WHERE kind = ? AND cache_key = ?",
    )
    .get(kind, key);
  if (!row) return null;
  db.prepare(
    "UPDATE fork_provider_cache SET last_used_at = ? WHERE kind = ? AND cache_key = ?",
  ).run(now, kind, key);
  if (now - row.fetched_at > HARD_AGE_MS) return null;
  let value: T;
  try {
    value = JSON.parse(row.payload_json) as T;
  } catch {
    return null;
  }
  return {
    value,
    sources: parseSources(row.sources_json),
    fetchedAt: row.fetched_at,
    fresh: now - row.fetched_at < ttlMs,
  };
}

export function writeProviderCache<T>(
  db: Database.Database,
  kind: string,
  key: string,
  value: T,
  sources: SourceRef[],
  { maxBytes = DEFAULT_MAX_BYTES, now = Date.now() }: { maxBytes?: number; now?: number } = {},
): void {
  const payload = JSON.stringify(value);
  const sourceJson = JSON.stringify(sources);
  const bytes = Buffer.byteLength(payload) + Buffer.byteLength(sourceJson);
  db.prepare(
    `INSERT INTO fork_provider_cache
       (kind, cache_key, payload_json, sources_json, bytes, fetched_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind, cache_key) DO UPDATE SET
       payload_json = excluded.payload_json,
       sources_json = excluded.sources_json,
       bytes = excluded.bytes,
       fetched_at = excluded.fetched_at,
       last_used_at = excluded.last_used_at`,
  ).run(kind, key, payload, sourceJson, bytes, now, now);
  enforceProviderCacheCap(db, { maxBytes, now });
}

/** Evict least-recently-used rows until the pool fits, plus ancient ones. */
export function enforceProviderCacheCap(
  db: Database.Database,
  { maxBytes = DEFAULT_MAX_BYTES, now = Date.now() }: { maxBytes?: number; now?: number } = {},
): void {
  db.prepare("DELETE FROM fork_provider_cache WHERE last_used_at < ?").run(now - HARD_AGE_MS);
  const total = db
    .prepare<[], number>("SELECT COALESCE(SUM(bytes), 0) FROM fork_provider_cache")
    .pluck()
    .get();
  let excess = Number(total) - maxBytes;
  if (excess <= 0) return;
  const rows = db
    .prepare<[], { kind: string; cache_key: string; bytes: number }>(
      "SELECT kind, cache_key, bytes FROM fork_provider_cache ORDER BY last_used_at LIMIT 500",
    )
    .all();
  const drop = db.prepare("DELETE FROM fork_provider_cache WHERE kind = ? AND cache_key = ?");
  for (const row of rows) {
    if (excess <= 0) break;
    drop.run(row.kind, row.cache_key);
    excess -= Number(row.bytes);
  }
}

export function dropProviderCache(db: Database.Database, kind: string, key: string): void {
  db.prepare("DELETE FROM fork_provider_cache WHERE kind = ? AND cache_key = ?").run(kind, key);
}

export function providerCacheBytes(db: Database.Database): number {
  return Number(
    db
      .prepare<[], number>("SELECT COALESCE(SUM(bytes), 0) FROM fork_provider_cache")
      .pluck()
      .get(),
  );
}
