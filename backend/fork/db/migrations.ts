// fork.db migrations. fork.db is a SEPARATE SQLite file beside aurral.db, with
// its own PRAGMA user_version. Nothing here ever opens or migrates aurral.db, so
// upstream's schema version and upgrade gate are untouched.

export const FORK_MIGRATIONS: readonly string[] = [
  // 1: provider settings + provider-sourced catalog
  `
  CREATE TABLE fork_provider_settings (
    provider_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 100,
    -- JSON object; secret fields encrypted with backend/config/encryption.ts helpers.
    credentials_encrypted TEXT,
    options_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- Artists Aurral knows about only through non-MusicBrainz providers, plus
  -- MB artists whose catalog came from fallback. fork_id is the fork-local ID
  -- used in URLs when mbid is NULL (e.g. "fa_<ulid>").
  CREATE TABLE fork_artists (
    fork_id TEXT PRIMARY KEY,
    mbid TEXT UNIQUE,
    name TEXT NOT NULL,
    sort_name TEXT,
    image_url TEXT,
    genres_json TEXT NOT NULL DEFAULT '[]',
    fallback TEXT NOT NULL CHECK (fallback IN ('emptyCatalog', 'missingArtist')),
    refreshed_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE fork_albums (
    fork_id TEXT PRIMARY KEY,
    artist_fork_id TEXT NOT NULL REFERENCES fork_artists(fork_id) ON DELETE CASCADE,
    mbid TEXT,
    title TEXT NOT NULL,
    primary_type TEXT,
    release_date TEXT,
    cover_url TEXT,
    explicit INTEGER,
    track_count INTEGER,
    refreshed_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX fork_albums_artist ON fork_albums(artist_fork_id);

  CREATE TABLE fork_tracks (
    fork_id TEXT PRIMARY KEY,
    album_fork_id TEXT NOT NULL REFERENCES fork_albums(fork_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    track_number INTEGER,
    duration_ms INTEGER,
    isrc TEXT,
    explicit INTEGER
  );
  CREATE INDEX fork_tracks_album ON fork_tracks(album_fork_id);

  -- Which provider(s) supplied each entity, and their external IDs.
  CREATE TABLE fork_source_refs (
    entity_kind TEXT NOT NULL CHECK (entity_kind IN ('artist', 'album', 'track')),
    entity_fork_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    url TEXT,
    PRIMARY KEY (entity_kind, entity_fork_id, provider_id)
  );
  CREATE INDEX fork_source_refs_external ON fork_source_refs(provider_id, external_id);
  `,
  // 2: Beets job runs (one at a time) + run log
  `
  CREATE TABLE fork_beets_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    dry_run INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'cancelled')),
    config_hash TEXT NOT NULL,
    summary_json TEXT,
    log_path TEXT
  );
  CREATE UNIQUE INDEX fork_beets_one_running ON fork_beets_runs(status) WHERE status = 'running';
  `,
  // 3: generic outside index (Beets is the first source) + sync runs
  `
  -- One row per outside indexer (e.g. 'beets'). Off by default.
  CREATE TABLE fork_outside_index_sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    -- Set once when the source auto-switched itself on; never auto-on again after.
    auto_enabled_at INTEGER,
    -- Non-secret settings (beet path, venv, config path, path mappings, schedule).
    settings_json TEXT NOT NULL DEFAULT '{}',
    last_synced_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- What the outside index says about each file. Path is as Aurral sees it.
  CREATE TABLE fork_outside_index_entries (
    source_id TEXT NOT NULL REFERENCES fork_outside_index_sources(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    source_item_id TEXT,
    title TEXT,
    artist TEXT,
    artist_credit TEXT,
    album_artist TEXT,
    album TEXT,
    track_number INTEGER,
    disc_number INTEGER,
    year INTEGER,
    duration_ms INTEGER,
    recording_mbid TEXT,
    release_mbid TEXT,
    release_track_mbid TEXT,
    release_group_mbid TEXT,
    artist_mbid TEXT,
    album_artist_mbid TEXT,
    data_source TEXT,
    -- 1 = the source (Beets) identified this track; Aurral's cascade/cleanup skip it.
    identified INTEGER NOT NULL DEFAULT 0,
    synced_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (source_id, path)
  );
  CREATE INDEX fork_outside_index_recording ON fork_outside_index_entries(recording_mbid);
  CREATE INDEX fork_outside_index_identified ON fork_outside_index_entries(path) WHERE identified = 1;

  CREATE TABLE fork_outside_index_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('preview', 'apply')),
    status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'stale')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    plan_hash TEXT,
    read_via TEXT,
    summary_json TEXT,
    sample_json TEXT,
    error TEXT
  );
  CREATE INDEX fork_outside_index_runs_source ON fork_outside_index_runs(source_id, id);
  `,
  // 4: Beets extras, settings, approved Beets jobs, and change runs
  //    (ID correction, /run/media path fix, clean-version stripping) with revert data
  `
  ALTER TABLE fork_outside_index_entries ADD COLUMN flex_json TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE fork_outside_index_entries ADD COLUMN album_json TEXT NOT NULL DEFAULT '{}';

  CREATE TABLE fork_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- A Beets job preview the user can approve. The run must match preview_hash.
  CREATE TABLE fork_beets_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    job_json TEXT NOT NULL,
    overlay_path TEXT NOT NULL,
    overlay_hash TEXT NOT NULL,
    preview_hash TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('previewed', 'running', 'done', 'failed', 'discarded', 'stale')),
    run_id INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  ALTER TABLE fork_beets_runs ADD COLUMN job_id INTEGER;
  ALTER TABLE fork_beets_runs ADD COLUMN kind TEXT;

  -- Preview -> approve -> apply -> revert runs for changes Aurral's fork makes
  -- to aurral.db. Items hold the exact before/after of every row touched.
  CREATE TABLE fork_change_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('idCorrection', 'pathFix', 'cleanVersion')),
    status TEXT NOT NULL CHECK (status IN ('previewed', 'applied', 'reverted', 'stale', 'failed', 'discarded')),
    plan_hash TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '{}',
    summary_json TEXT NOT NULL DEFAULT '{}',
    sample_json TEXT NOT NULL DEFAULT '[]',
    log_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    applied_at INTEGER,
    reverted_at INTEGER
  );
  CREATE INDEX fork_change_runs_kind ON fork_change_runs(kind, id);

  CREATE TABLE fork_change_items (
    run_id INTEGER NOT NULL REFERENCES fork_change_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    target TEXT NOT NULL,
    target_id TEXT NOT NULL,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    PRIMARY KEY (run_id, seq)
  );

  -- IDs an applied ID-correction run gave each file. Library scans read these so
  -- a rescan keeps Beets' IDs instead of the file's old tags. Revert deletes them.
  CREATE TABLE fork_identity_overrides (
    path TEXT PRIMARY KEY,
    run_id INTEGER NOT NULL,
    ids_json TEXT NOT NULL
  );
  CREATE INDEX fork_identity_overrides_run ON fork_identity_overrides(run_id);

  -- Clean versions held back from categories/playlists/flows (hidden) or only flagged.
  CREATE TABLE fork_clean_quarantine (
    track_id INTEGER PRIMARY KEY,
    path TEXT,
    run_id INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('hidden', 'flag')),
    reasons_json TEXT NOT NULL DEFAULT '[]',
    confidence TEXT NOT NULL,
    file_moved_to TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX fork_clean_quarantine_path ON fork_clean_quarantine(path);
  `,
  // 5: clean-version replacement tracking. Flagged tracks auto-start
  // replacement in the background (explicit twin held-back, or an
  // explicit-only download search); these columns record where each
  // flagged track is in that process so the work is resumable and visible.
  `
  ALTER TABLE fork_clean_quarantine ADD COLUMN replacement_status TEXT NOT NULL DEFAULT 'pending';
  ALTER TABLE fork_clean_quarantine ADD COLUMN replacement_detail TEXT;
  ALTER TABLE fork_clean_quarantine ADD COLUMN replacement_track_id INTEGER;
  ALTER TABLE fork_clean_quarantine ADD COLUMN replacement_job_id TEXT;
  ALTER TABLE fork_clean_quarantine ADD COLUMN replacement_baseline TEXT;
  ALTER TABLE fork_clean_quarantine ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE fork_clean_quarantine ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
  `,
  // 6: album details come from every enabled metadata provider, not one
  // hard-coded source. Keep the merged tracklist, preview URL, disc number and
  // deluxe/expanded candidates beside the cached album so the UI and the
  // download queue see the same edition.
  `
  ALTER TABLE fork_tracks ADD COLUMN disc_number INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE fork_tracks ADD COLUMN preview_url TEXT;
  ALTER TABLE fork_albums ADD COLUMN editions_json TEXT NOT NULL DEFAULT '[]';
  -- Set after one all-provider detail pass so a page load does not re-query
  -- every provider on every request. NULL means "not resolved yet".
  ALTER TABLE fork_albums ADD COLUMN details_checked_at INTEGER;
  `,
  // 7: one merged cache pool for provider answers, with provenance. A row is
  // replaced in place when refreshed (never duplicated), remembers which
  // provider refs supplied it so a re-fetch can target them, and the table is
  // kept under a size cap by evicting the least recently used rows.
  `
  CREATE TABLE IF NOT EXISTS fork_provider_cache (
    kind TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    bytes INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (kind, cache_key)
  );
  CREATE INDEX IF NOT EXISTS fork_provider_cache_lru ON fork_provider_cache (last_used_at);
  `,
];
