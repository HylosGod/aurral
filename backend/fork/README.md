# backend/fork

Everything specific to HylosGod/aurral lives here so rebases on upstream
(lklynet/aurral) stay conflict-free. See [docs/FORK.md](../../docs/FORK.md).

- `metadata/` provider contract, registry (parallel query, merge by priority), the 8 core providers (MusicBrainz, Deezer, Spotify, Discogs, AcoustID, Last.fm, cover art, LRCLIB), catalog fallback with a fork.db cache.
- `db/` separate `fork.db` with its own migrations (never touches `aurral.db` or its `user_version`); provider settings with encrypted credentials.
- `beets/` bring-your-own-Beets core (self-contained, plugin-bundleable): finds the user's own `beet`, discovers its plugins (read-only), reads its `library.db` read-only, plans the sync. Overlay builder, allowlisted job runner (`runBeetsJob`), access modes (executable, container exec, mount-only).
- `outsideIndex/` generic outside index in `fork.db` (Beets first): preview/apply sync, identified-by-Beets skip check, nightly hook.
- `routes/metadataProviders.ts` settings API (`/api/fork/...`), mounted from `backend/routes/api.ts`.
- `service.ts` registry (8 core + `beets:*` providers) and cached Beets discovery; `scheduler.ts` nightly timer started from `backend/server.ts`.
- `beetsJobs/` Beets job service: 0600 overlay, dry-run preview, approval of that preview, run + log.
- `changes/` generic preview/approve/apply/revert run store for aurral.db row changes; `/run/media` path fix.
- `outsideIndex/idCorrection.ts` pushes Beets-identified IDs into aurral.db (revertible); `scanHooks.ts` is what the upstream wiring points call.
- `policies/` version type (Explicit only / Clean only / Both) and clean-version stripping (detection, store, opt-in quarantine move).
- `routes/forkTools.ts` admin API for the above; `libraryGlue.ts` production handles (aurral.db, data dir, search index refresh).
