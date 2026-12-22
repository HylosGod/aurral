# HylosGod/aurral fork

## What this is (and is not)

"The fork" in this repository means the **server build** of Aurral maintained
here. The **Android app** (`packaging/android/`) is a separate, unofficial
client artifact that points back at this repository - it is not the official
Aurral app.

This is an **unofficial** build, not affiliated with the upstream Aurral
project. It is also not a different product: same UI, same data model, same
API. The fork adds features and gives the server more control; it adds no
telemetry, no analytics, no ads and no phone-home of its own. Everything
shipped here is in this public repository - the whole codebase - so anyone can
read what runs before they run it. That applies to the server and to the APK.

## What the fork adds over the standard server

- **Metadata providers beyond MusicBrainz**: Deezer, Discogs, Spotify,
  Last.fm, AcoustID, Cover Art Archive, LRCLIB lyrics and every plugin your
  own Beets loads - each one a selectable setting with enable/disable,
  priority and its own credentials. Album details, tracklists, editions,
  covers and previews are merged from every enabled provider (a failing one
  can't blank or hang the page), with the deluxe/expanded edition as the
  default and per-album edition pinning.
- **Remote account approval**: people can request an account from the app or
  sign-in page; admins approve or deny from anywhere (Settings > Users, with
  an inbox notification and an Android notification), and never handle the
  password (it is hashed on arrival).
- **Password recovery and maintenance email**: account requests capture a
  required email address; an admin's **Reset password** sets a one-time
  temporary password, ends that account's sessions, emails the temporary
  password to the address on file and forces the person to choose a new
  password at their next sign-in. The same addresses receive maintenance
  notices an admin deliberately sends. Needs an SMTP server configured under
  Settings > Notifications > Email. Email can stay off: saving other settings
  (including default permissions) never requires a sender address, and one is
  only required when email is turned on.
- **Listen and identify**: a short clip from the microphone is recognized
  with the open-source Shazam client and matched against your library.
  AcoustID stays available for full-file fingerprint matching.
- **Bring-your-own Beets**: live Beets worker, outside index, ID correction,
  path fix, Beets job previews/approval/revert.
- **Clean-version handling**: flagged clean/censored copies are replaced in the
  background, never silently deleted.
- **Library polish**: duplicate artist/album cleanup, refresh-metadata
  actions, contained singles hidden from lists, soundtracks stay albums (no
  auto playlists), provider-only artists get the full artist page.
- **Native Android client** in `packaging/android/`.

## Design goal

**Full Beets parity: "if Beets can do it, Aurral can do it."**

- Every metadata provider Beets supports is available in Aurral, plus any extra
  providers the user adds (he supplies tokens/logins for each).
- Every cleanup and enrichment step that can be stacked on Beets can be stacked
  on Aurral, for both metadata enrichment and file organization.
- Providers and cleanup steps are **selectable options in Aurral's UI**, each with
  enable/disable, priority, and its own token/login fields. Nothing is hardcoded on.
- The cleanup engine is the user's **own Beets** (**bring your own Beets**). The
  fork does not bundle or pin a Beets build; anyone who downloads the fork
  connects the Beets they built or installed themselves. Aurral discovers that
  build's version and plugins and runs it through a config overlay. It runs
  nightly between **3 and 5 AM** (or a chosen morning time), one job at a time,
  with a dry-run preview and a run log.

## Bring-your-own-Beets

- **Connect:** settings for the `beet` executable path, an optional venv path,
  and an optional path to the user's own Beets config. Auto-detect order:
  explicit setting, `PATH`, `~/.local/bin`, venv setting.
- **Discover:** parse `beet version` (Beets version + loaded plugins) and
  optionally `beet config`, so the UI offers only what that local build supports.
- **Configure:** Aurral writes a separate `overlay.yaml` and runs
  `beet -c <overlay> ...`. The user's own Beets config is never modified.
- **Run:** scheduled nightly 3-5 AM (or a chosen morning time), one job at a
  time, dry-run by default, every run logged in `fork.db`.

See `backend/fork/beets/README.md`.

**Status (Dec 9, 2026, uncommitted):** connect + discover are built. Aurral finds `beet`
(setting, `PATH`, `~/.local/bin`, venv), runs only read-only `beet version` (and
`beet config` when "Read `beet config`" is on), and registers **one provider per loaded
metadata plugin** as `beets:<plugin>` (sources such as musicbrainz, discogs, deezer,
spotify, beatport, bandcamp, chroma; enrichment such as fetchart, lyrics, lastgenre,
mbsync; and any unknown/third-party plugin). They appear on the Metadata providers page
automatically, **off until enabled**, after the 8 core providers (priority 300+). A Beets
provider is not queried live; enabling it adds its plugin to the Aurral overlay for
Beets runs, and what Beets finds comes back through the library sync below. Pure
utility plugins (web, info, media-server updaters...) and cleanup steps (ftintitle,
zero, scrub...) are reported in discovery but not listed as providers. The Beets core
(`backend/fork/beets/`) imports only Node built-ins and its own files, so it can later
be bundled into a stock Aurral API-1 plugin; a test enforces that boundary.

## Core provider set (first build)

| Provider                                         | Credentials          | Capabilities                                       | Beets plugin (if the user's build has it) |
| ------------------------------------------------ | -------------------- | -------------------------------------------------- | ----------------------------------------- |
| MusicBrainz (existing service)                   | none                 | artist search, catalog, album/track lookup, genres | musicbrainz, mbsync                       |
| AcoustID fingerprinting                          | API key (+ `fpcalc`) | fingerprint                                        | chroma                                    |
| Deezer                                           | none (public API)    | artist search, catalog, lookups, art               | deezer                                    |
| Spotify                                          | client ID + secret   | artist search, catalog, lookups, art               | spotify                                   |
| Discogs                                          | personal token       | artist search, catalog, lookups, art, genres       | discogs                                   |
| Album art (Cover Art Archive + fetchart sources) | none                 | art                                                | fetchart, embedart                        |
| Lyrics (LRCLIB)                                  | none                 | lyrics                                             | lyrics                                    |
| Last.fm genres                                   | API key              | genres                                             | lastgenre                                 |
| YouTube Music                                    | none (unofficial)    | artist search, catalog, album/track lookup, art    | -                                         |

YouTube Music is keyless but **off by default**: it goes through the same
unofficial Innertube session as playlist imports and artist videos, so enable
it from Settings > Metadata providers when you want its results. It answers
artist search, artist catalogs, album lookup (with tracklists), track lookup
and artwork.

**Soulseek (slskd) is download-only. It is not a metadata source and is never
used for metadata or fallback.**

### Provider-backed search fallback (built Dec 19, 2026)

When `/api/search/unified` finds no artist, album or track for a query, the
server asks the enabled artist-search providers for the best matching artist,
resolves that artist's catalog into fork.db (bounded to 8 seconds), and re-runs
the search against the cached provider entries. For example,
"Billy Blue I'll Be Around" lands on Billy Blue and his `Billy Goat` album even
though Aurral's own catalog has no such track. Ordinary searches never take
this path, so the extra provider calls only happen when the result would
otherwise be empty.

## Artist-search failure modes

1. **Empty catalog**: MusicBrainz has the artist but no albums.
   Test case: _Sticky Fingerz_ (MB `b631622d-209b-40e8-9fe1-f5a8bcf70d6c`), songs
   "I Am Money" and "Get It Up" (believed to be on the same album).
2. **Missing artist**: MusicBrainz has no entry.
   Test case: _Crime Affiliates_ (Deezer lists 1 album).

Both fall back to the other **enabled metadata providers** in priority order
(`backend/fork/metadata/fallback.ts`). Artists with no MBID get a fork-local ID
stored in `fork.db`.

## Layout and rebase rules

- All fork code lives in `backend/fork/` (and later `frontend/src/fork/`).
- Fork data lives in a separate `fork.db` beside `aurral.db`, with its own
  `user_version`. Fork migrations never touch `aurral.db` or upstream's schema version.
- Upstream files are touched only at small, listed wiring points. Each touched line is
  marked `Fork wiring point` in the source. Current list (15 files):
  1. `backend/routes/api.ts`: mounts `backend/fork/routes/metadataProviders.ts` (which
     also mounts `forkTools.ts`) under `/api/fork`.
  2. `backend/server.ts`: starts/stops the fork's nightly timer (`backend/fork/scheduler.ts`).
  3. `backend/services/libraryFileScanner.ts`: `forkScanExclusion()` skips the
     clean-version quarantine folder and (opt-in) Beets folders; `forkScanMetadata()`
     keeps IDs an applied ID correction gave a file, so a rescan doesn't undo it.
  4. `backend/services/libraryFiles/cleanup.ts`: "Clean up Library" leaves quarantined
     clean versions alone and skips tag-fill for files Beets identified
     (`isIdentifiedByOutsideIndex()`).
  5. `backend/services/playlists/flowPlaylistConfig.ts`: hidden clean versions stay out
     of saved playlists and flows (`forkFilterPlaylistTracks()`).
  6. `frontend/src/pages/Settings/settingsSections.ts`: shows the hidden `metadata`
     section as "Metadata providers" in the Music group, directly below Downloads, plus
     search keywords.
  7. `frontend/src/pages/Settings/sections/MetadataSection.tsx`: renders
     `frontend/src/fork/MetadataProvidersGroups.tsx`.
  8. `backend/services/downloadJobs/downloadWorker.ts`: the worker loop doesn't start
     the next queued download while the temp-folder space gate is tripped (rechecks every 30 s).
  9. `backend/services/download/sourcePipeline.ts`: the download phase waits (30 s) while
     the gate is tripped; track and album finalize wait before moving into the Library when
     the move wouldn't free the temp folder.
  10. `backend/services/slskdOrchestrator.ts`: slskd finalize waits before the move under the
      same rule.
  11. `frontend/src/pages/ActivityPage.tsx`: space-gate banner on the Downloads queue view.
  12. `frontend/src/pages/Settings/sections/LibrarySection.tsx`: space-gate settings group
      below "Library folder".
  13. `backend/services/providers/metadataProvider.ts`: appends provider-only artists and
      albums cached in `fork.db` to `searchArtists`, `searchAlbums` and
      `searchUnifiedCatalog` (`backend/fork/search/catalogMerge.ts`), so `/api/search`
      and `/api/search/unified` find them under their fork-local IDs.
  14. `backend/services/unifiedSearchService.ts`: `hasMbid` is true only for real UUIDs,
      so a fork-local artist ID is never mistaken for a MusicBrainz MBID.
  15. `backend/services/managedSlskd.ts`: a managed slskd forced share scan gets thirty
      minutes to finish before startup is declared failed (a large shared library on a
      spinning disk needs it), and a launch that fails before commit schedules a retry
      with backoff instead of leaving slskd down until the next restart.
- Provider HTTP traffic reuses upstream clients (MusicBrainz/AurralBrainz, Deezer,
  LRCLIB), which already cache, pace, and back off. New providers need the same.

## Policies (built Dec 9, 2026)

- Version type (`policies/explicitFilter.ts`): Explicit only (default), Clean only or
  Both; global, per genre and per artist (artist beats genre beats global). Only the
  global choice is in the UI; the API stores all three scopes.
- Clean-version stripping (`policies/cleanVersion.ts` detection,
  `policies/cleanVersionStore.ts` preview/apply/revert, `policies/cleanVersionPurge.ts`
  the opt-in file quarantine move). See "Clean-version stripping" below.
- The Plexamp request-flow placeholder (`policies/plexampRequests.ts`) was deleted: it
  had no code behind it and the design is still an open question below.

## Clean-version stripping (built Dec 9, 2026)

- **Detection** combines title markers (title, `trackdisambig`, album disambiguation,
  bracketed "(Clean)", "[Radio Edit]", "Edited", "Clean Version"...), explicit flags
  (Deezer `explicit_content_lyrics` / `explicit_lyrics`, Spotify `explicit`,
  MusicBrainz/Beets flex fields, `rtng` / `ITUNESADVISORY` file tags when "read file
  tags" is on) and duration-tolerant pairing with an explicit partner in the same
  album/artist. Every candidate gets a confidence (high/medium/low) and reasons.
- **False positives:** a song literally titled "Clean", a clean-only release (no
  explicit partner anywhere) and anything low-confidence go to review and are never
  auto-selected. Medium is selectable only with "include medium".
- **Actions:** remove from playlists, hide (quarantine in Aurral), or flag only. Every
  action is preview -> approve that exact preview (run id + hash; a changed row makes
  the run stale) -> apply -> run log -> revert. Files are never deleted. The optional
  file quarantine move is off by default, opt-in per apply, confined to the configured
  quarantine folder, refuses cross-filesystem moves and overwrites, and reverts by
  moving the file back.
- **Honoured elsewhere:** scans skip the quarantine folder, Clean up Library leaves
  quarantined files alone, and saved playlists/flows drop hidden clean versions
  (wiring points 3-5).
- **Not yet:** genre categories don't change when a version is hidden (the track stays
  in the library tables); download selection doesn't use version type yet.

## Outside index and Beets library sync (built)

Aurral gets a general outside-index feature in fork code, so another tool's index of the music drives can feed Aurral's library. Beets is the first source that uses it.

- **Off by default.** Aurral accepts outside indexed folders, but the connection is switched off until something turns it on. A stock install of the fork behaves like upstream.
- **The Beets plugin switches it on.** Once the Beets plugin is installed and finds a working local `beet`, the plugin turns the outside-index connection on for the folders Beets manages. The user can switch it back off in settings.
- **Generic, not Beets-only.** The outside-index side takes any source's index for a drive or folder, marked with where it came from (same pattern as `friendLibraryService.ts`), so other indexers can plug in later.
- **Nightly sync with a preview.** After each nightly Beets run, the sync copies Beets' library (`library.db`, read-only, short reads outside Beets' write window; `beet ls` / `beet export` as the fallback) into Aurral's library. It shows a preview of what will be added, changed and removed before applying.
- **No double scanning.** Folders managed by Beets are excluded from Aurral's own scans while the connection is on, so the same songs don't appear twice.
- **Fix old paths first.** The 7,694 songs still stored under the old `/run/media/user/Music` path are corrected to `/mnt/music` before the first sync.
- **Renames and moves.** When Beets renames or moves a file, the sync updates the existing song in Aurral instead of adding a new copy.
- **Storage stays put.** The sync never moves or restructures files and never touches official Aurral data outside the fork's tables and the outside-index entries.

**Built (Dec 9, 2026, uncommitted):**

- `fork.db` migration 3: `fork_outside_index_sources` (generic, one row per indexer; Beets is `beets`, off by default, `auto_enabled_at` makes the "Beets switches it on" step happen once only), `fork_outside_index_entries` (per file: path as Aurral sees it, Beets item id, title/artist/album/track/disc/year/duration, recording/release/release-track/release-group/artist/album-artist MBIDs, data source, `identified`), `fork_outside_index_runs` (every preview/apply with summary, sample, plan hash, errors).
- Reading Beets: `library.db` opened with `node:sqlite` `readOnly` + `PRAGMA query_only`, in 2,000-row id-keyed batches; fallback `beet export -f jsonlines` (if the export plugin is loaded) or `beet ls -f`. Path mappings rewrite Beets' paths to Aurral's (e.g. `/mnt/music` -> `/music`).
- Preview: diff by path, then by recording MBID (renames/moves update the existing entry), listing adds, changes (with changed fields and newly identified tracks), removes, and a plan hash. Preview writes no entries.
- Apply: re-reads Beets and applies only if the plan hash still matches the approved preview (otherwise "preview again"), in one fork.db transaction.
- Nightly hook: every 10 minutes the fork timer checks the Beets schedule window (default 03:00-05:00 local); once per day it re-probes Beets and records a preview. It applies on its own only when "Apply nightly without asking" is on (off by default).
- `isIdentifiedByOutsideIndex()` / `partitionByOutsideIdentification()` in `backend/fork/outsideIndex/store.ts` are the skip check for the fork's per-track provider cascade and cleanup.

**Also built (Dec 9, 2026, second pass):**

- **ID correction** (`outsideIndex/idCorrection.ts`, `changes/`): pushes Beets'
  recording/release/release-group/artist IDs (and, optionally, album and artist rows)
  into Aurral's `library_tracks` / `library_albums` / `library_artists` with preview ->
  approve -> apply -> run log -> revert. Fills empty fields by default; "overwrite" also
  replaces differing ones. Conflicts (e.g. an MBID already used by another row) are
  listed and skipped. Applied IDs are recorded in `fork_identity_overrides` so a rescan
  keeps them. Search index and library query cache are refreshed for touched rows.
- **Scans and cleanup honour the outside index:** cleanup skips tag-fill for files
  `isIdentifiedByOutsideIndex()` says Beets identified; "Exclude Beets folders from
  Aurral scans" (off by default) skips the Beets music directory (stored at save time).
- **Path fix tool** (`changes/pathFix.ts`): rewrites a path prefix (default
  `/run/media/user/Music` -> `/mnt/music`) in Aurral's track/file rows with preview,
  approval, optional on-disk existence check, run log and revert. Built and tested on
  fixtures; **not run on live data**.
- **Flexible attributes and album fields:** the reader keeps `item_attributes` (e.g.
  `data_source`, `deezer_track_id`, `itunesadvisory`), extra item columns (isrc, genre,
  trackdisambig...) and album columns plus `album_attributes` (e.g. `discogs_albumid`).
- **Installed but not enabled plugins** (e.g. discogs on the user's Beets) are found by
  scanning the `beetsplug` package and shown as "Beets · installed"; enabling one adds it
  to the Aurral overlay only.

### Beets is the authority on identification (built; applied through ID correction)

Added Dec 9, 2026. Driven by the MusicBrainz no-match diagnosis of Clean up Library run #4. There were 1,694 unmatched tracks. In 1,217 of them, the release-track ID points at a different edition of the same album, and most of those files are Soulseek downloads. The rest are mostly combined artist names, like "21 Savage, Metro Boomin", and tagless files.

- **Beets' `library.db` is the source of truth for whether a track is identified.** If Beets has matched a track, the sync treats it as identified. Aurral's own matching never overrides that.
- **Corrected IDs go along with the sync.** Once Beets fixes a track, the sync pushes the corrected MusicBrainz IDs and metadata into Aurral's copy of that track. That covers fixed mismatched edition IDs, split combined artists, and newly tagged files. The IDs pushed are the recording, release, release-track, release-group and artist IDs, plus album artist, artist credits, title, album, track and disc number, and year.
- **Marked as identified, so no re-querying.** Aurral flags those tracks as identified by Beets. Cleanup runs and the metadata-provider cascade skip them, so they're no longer sent to MusicBrainz, Deezer or the others, and they no longer show up as unmatched. That also takes load off MusicBrainz's rate limit.
- **No duplicates.** The sync updates the existing Aurral track in place, matched by file path first and then by recording ID. It doesn't add a new track. Albums and artists are merged by their MusicBrainz IDs, so a corrected artist credit doesn't create a second artist.
- **When Beets hasn't matched a track,** it stays unmatched in Aurral and goes through the normal provider cascade as it does today.
- **Out of scope here:** Aurral writing tags itself. Writing tags to the files stays Beets' job.
- **The preview shows these changes.** The nightly sync preview lists the tracks that will become identified and the IDs that will change, before anything is applied.

### Where it lives in settings

- **Category:** a "Metadata providers" page in Settings, under the Music group next to Downloads. Upstream already has a hidden `metadata` section (`frontend/src/pages/Settings/settingsSections.ts`, holding only the "Metadata server" option), so the fork shows that section, renames it "Metadata providers", and moves it to the Music group instead of adding a brand-new category.
- **Sidebar placement:** "Metadata providers" sits directly below "Downloads" in the settings sidebar. In the sidebar the user runs today (Server, General, Connection, Users, Library, Monitoring, Downloads) that makes it the last entry, right after Downloads; in the newer upstream layout (Music group: Library, Downloads) it is the next entry in the same group. Below fits better than above because the order then follows the music flow: library, then getting files, then tagging them.
- **Version type preference:** the Metadata providers page has a "Version type" setting with three choices: Explicit only, Clean only, or Both. the user's default is **Explicit only** (explicit/unedited versions; no clean versions). It drives clean-version stripping (`backend/fork/policies/explicitFilter.ts`, `cleanVersion.ts`). Using it when picking which release to download/match is not wired yet.
- **Why not "Indexers" or Downloads:** Downloads already lists Prowlarr's search indexers for finding files, so an "Indexers" name would clash, and mixing metadata sources into Download clients would blur download-only sources like Soulseek with metadata sources.
- **What's listed there:** every metadata client (MusicBrainz, Discogs, Deezer, Spotify, AcoustID, cover art, lyrics, Last.fm, extra token-based providers) plus outside indexes like the Beets library sync. Each one is enabled or disabled, ordered by priority, and configured (tokens, test button) from this page, the same way the Download clients list works.
- **Outside index switch:** the "Outside indexes" connection toggle lives on this page, off by default; the Beets plugin flips it on once installed.

### Artist credit preview (built Dec 19, 2026)

Settings > **Metadata providers** > **Artist credit preview** checks a combined
credit against every enabled provider that supports artist search - not just
MusicBrainz. It reports one of three answers:

- **One group artist** - the full credit is a known artist on two or more
  providers (or one provider while the parts are not all known). Example:
  Earth, Wind & Fire. It stays a single entity.
- **Collaboration** - the full credit is unknown but every part is known.
  Example: Kanye West & Jay-Z, or Masego & Devin Morrison. The first artist is
  the owner and every part is listed as a catalog the release belongs to.
- **Needs review** - the providers disagree; nothing is changed.

This is a preview only: it does not rewrite the library yet. It exists so a
future migration can be approved before touching artist identity, album
ownership, or Subsonic IDs.

### Cascading metadata providers (no-match fallback)

- **What it solves:** tracks with no MusicBrainz match (about 1,694 in the user's library) get looked up in other providers instead of staying unmatched.
- **How it asks:** for each unmatched track, Aurral asks each enabled provider "do you know this track?" (artist, album, title, duration; plus the AcoustID fingerprint when available). The **first provider that returns a confident match wins** and fills in the metadata. A confident match means the artist exists at that provider and the track is confirmed in that artist's catalog (album or single), with title/duration within tolerance; a name-only hit is not enough.
- **Order:** providers are tried one by one in the order set on the Metadata providers page (drag to reorder, toggle each on/off). Optional **parallel mode** asks several at once and still picks the highest-priority confident answer.
- **Starting candidates:** MusicBrainz, AcoustID, Deezer, Bandcamp. Bandcamp has no official public metadata API, so it needs a scraper-style provider and is the most fragile of the four. Room for **up to 20 providers** in the list.
- **Record of where it came from:** every match stores which provider supplied it, its confidence, and the provider's own ID, so it can be re-checked later or upgraded to a MusicBrainz match when MusicBrainz adds the artist.
- **No match anywhere:** the track goes to a review list instead of being guessed.
- **Rate limits:** each provider keeps its own pacing and backoff (MusicBrainz 1 request/second), and results are cached so the same track isn't asked twice.
- Builds on the existing provider registry and fallback (`backend/fork/metadata/registry.ts`, `fallback.ts`), extending it from artist search to per-track matching.

## Planned fork plugins (design only, not built)

Account-import plugins that pull a user's own listening data into **that user's** Aurral account (per-user OAuth, not server-wide). Built on Aurral's plugin API (import-list, settings-test and schedule capabilities); anything the API can't do goes in fork code with a listed wiring point. Imports preview first and never delete what's already in Aurral.

### 1. Spotify account import

- **Pulls:** followed artists, liked (saved) songs, the user's own playlists, and listening history.
- **Listening history limit:** the Web API only returns the most recent ~50 plays, so the plugin polls on a schedule to build history going forward. Full past history comes from Spotify's data export, which upstream already imports (Settings > Listening > Spotify, zip import); the plugin links to that instead of duplicating it.
- **Access tier (as of Dec 8, 2026):** Spotify's Personal tier (formerly Development Mode) serves at most 5 allowlisted users and the app owner needs Premium. The Business tier requires a registered business and KYB verification. So the public fork uses **bring-your-own Spotify app**: each server owner registers their own Personal-tier client ID and secret in the plugin settings. New Developer Terms take effect Jan 7, 2027 and should be reviewed before release.
- Shares its client credentials with the Spotify metadata provider where possible, but user tokens stay per user.

### 2. YouTube account import (harder, limited)

- **Pulls:** subscribed channels (mapped to artists where they match, e.g. official artist channels), liked videos (filtered to music), and the user's own playlists via the YouTube Data API.
- **Not available through the API:** watch history (removed from the API years ago). The fallback is a Google Takeout file import, like upstream's Spotify zip import.
- **Direct Takeout reading (planned enhancement):** the plugin reads Google Takeout files as-is, with no CSV-to-JSON conversion step (conversion was producing empty watch/listen history and drops context). It understands each Takeout file's structure: playlist CSVs (playlist metadata block plus "Video ID, Playlist Video Creation Timestamp" rows, or the newer single-header form), `subscriptions.csv` (channel ID, URL, title), `music library songs.csv` (video ID, song title, album, artist names), and watch history, which Takeout exports as HTML by default or JSON if chosen, not CSV. It keeps timestamps, video IDs, titles and channel names, handles a byte-order mark, CRLF line endings and quoted commas, previews what it parsed (row counts per file) before importing, and reports any file it couldn't read instead of silently producing nothing. YouTube Music plays in watch history (marked by the "YouTube Music" header) count as listening history; other videos only count if they match a song through the metadata providers.
- **YouTube Music:** has no official public API; likes and playlists are read through the regular YouTube Data API, and unofficial YouTube Music libraries are out of scope.
- **Access limits:** a Google Cloud project with OAuth, the `youtube.readonly` scope (needs Google's app verification to go beyond test users), and a 10,000-unit daily quota. Bring-your-own Google project, same as Spotify.
- Matching videos to real songs is fuzzy (titles like "Official Video", lyric uploads), so matches go through the metadata providers and unmatched items land in a review list.

### 3. Open slot

- Reserved for a future source (e.g. Apple Music, Tidal, Deezer account, SoundCloud). Same contract: per-user import, preview first, matches through metadata providers.

## Core fork requirements

### Runs in its own container

- The fork runs in its **own separate container**, isolated from the official Aurral instance (today the desktop AppImage on the Fedora box). It has its own data folder, its own `aurral.db` and `fork.db`, and its own port, so it can never read or write the official instance's data or settings.
- Music folders are mounted into the container explicitly; nothing outside those mounts is visible to it.

### Hard-coded temp-folder space gate

- **Built into the fork's code, always on.** Not a plugin and not a setting that can be switched off.
- **Built (Dec 10, 2026, uncommitted), with defaults.** Settings > Library, below "Library folder", has "Temp download folder" (empty = Aurral's staging folder `<data dir>/_staging`), "Temp download folder limit (GB)" (default 50, clamped 1-100,000), "Keep free on this drive (GB)" (default 5, clamped 1-10,000) and "Keep free on this drive (%)" (default 5, clamped 1-50). The free-space floor is max(GB, % of the volume). This replaces the earlier "no built-in default" idea: the gate always has numbers, so it never waits for setup. Stored in `fork.db` (`fork_settings`, key `spaceGate`).
- **Can't be turned off.** The settings parser keeps only the four fields above and clamps them; `enabled: false`, 0, negative, infinite or text values fall back to defaults or bounds. No env var and no route disables it (there is no disable endpoint). If the check itself fails or the volume can't be read, the gate holds downloads.
- **Where it acts:** before the worker starts the next queued job; before a source starts fetching (download phase, all sources including plugins, which run through the same pipeline); before a finished download is moved into the Library. In-flight transfers are never killed.
- **Moves:** a finished file inside the temp folder that moves to a Library on another drive is let through even while the gate is tripped, because that move frees the temp folder. It is held (re-queued after 30 s) when the source is outside the temp folder or the Library is on the same volume.
- **Visible:** a readable message naming the folder, used size vs limit, and free space vs floor, logged on each change between OK and holding (`downloads` log category), shown as a banner on the Downloads queue (Activity) and in the Library settings group. Status API: `GET /api/fork/space-gate` (signed-in users).
- Code: `backend/fork/spaceGate/` (`settings.ts`, `measure.ts`, `gate.ts`); UI `frontend/src/fork/SpaceGate.tsx`. Tests: `.tests/fork/fork-space-gate.test.ts`, `.tests/fork/fork-routes.test.ts`.
- **Why:** Aurral sits on one drive and downloads to that drive, then moves finished files to a different drive. If downloads outrun the moves, the temp folder fills the main drive.
- **What it watches:** the total size of the temporary download folder, plus free space on the drive it lives on.
- **What it does:** before any new download starts, and while downloads run, the gate checks the folder size. When the folder reaches the configured maximum, new downloads are **paused/blocked** (queued, not failed) until the move-to-other-drive step frees space. In-progress downloads that would push past the limit are held. It also blocks when the drive's free space drops below a floor, even if the folder is under its limit.
- **Order of operations:** the gate runs first, before downloading and before any move to the other drive; a move never starts if the destination drive lacks room for the file (the destination music drive was found full earlier, with 4.6 MB free).
- **Visible:** the Downloads page and logs show when the gate is holding downloads and why (folder size vs limit, free space).
- Lives in fork code with a listed wiring point in upstream's download pipeline (the spot where a queued job starts downloading and where finished files are moved).

### Multi-root library (core feature, design only)

Upstream has one Library folder (`downloadFolderPath`). The fork lets you set up **two or more library roots** (separate drives or mount points) and treats them as **one unified library**.

- **Settings:** the Library section lists roots instead of a single "Library folder". Each root has a path, a label, an on/off switch, a "default for new downloads" flag (exactly one root has it), and an optional free-space reserve. The temp-folder space gate sits next to this list.
- **One library view:** scanning, indexing, search, artist and album pages, file availability, and Plex/Lidarr path mapping cover every root. Each file records which root it lives on plus its path relative to that root, so a drive that mounts somewhere new only needs its root path changed, not a rescan. This also prevents a repeat of the 7,694 stale `/run/media` songs.
- **Nested or overlapping roots:** the user's setup has `/mnt/music/BigD` inside `/mnt/music`. The fork detects when one root sits inside another and tells the scan to skip the inner folder when scanning the outer root, so no file is indexed twice. Both setups have to work:
  - A single root `/mnt/music` (Big D comes along as a subfolder).
  - Two explicit roots, `/mnt/music` and `/mnt/music/BigD`.
- **Moving and consolidating between roots** (cleanup operations):
  - Move a single file, an album or a whole artist to another root, to balance free space (for example, `/mnt/music` is 100% full while Big D has 731 GB free) or to organize by artist or album.
  - Optional rules, such as "keep each artist on one root" or "move off any root above X% full", run with the nightly cleanup and preview the moves first.
  - Moves between drives can't be a simple rename. Each move copies the file, checks it (size plus hash), updates the database, and only then deletes the source. If anything fails, the original stays and the database is unchanged. Moves within one drive use rename.
  - Free space on the destination is checked first, with the same rule as the space gate. Moves run one job at a time and get logged.
  - Beets moves and renames go through the same path-update logic, so the library never gets copies.
- **Downloads** land on the default root, or on the root that already holds that artist if the "keep artist together" rule is on, and only if that root has room.
- **Upstream impact:** a single library path is assumed in many places, including library scan, file commit (`commitDownloadedFile`), storage health and path mapping. The fork wraps these in a fork-owned "library roots" module stored in `fork.db`, keeping upstream edits as small as possible for rebases.
- **Container:** with today's single `/mnt/music:/mnt/music` mount, both roots are visible in the container as is. Additional drives get one mount each.

## Deployment roadmap (decided Dec 9, 2026; nothing started)

**Phase 1: test container.** The existing Docker Aurral container in `~/Docker/Music-Stack` (container `aurral`, port 3001, currently stopped) gets repurposed as the fork's test container. It's a safe target: it has no library (0 albums), no users, and never finished first-run setup. Repurposing it will need (none of this is done yet):

- Point it at the fork's image instead of `ghcr.io/lklynet/aurral:latest`.
- Give it fresh data folders. The old `./config` stays as a backup and isn't reused.
- Add the music mount it never had: `/mnt/music:/music:z`. The `:z` is for SELinux; BigD shows up as `/music/BigD`.
- Point downloads and temp folders at the fork's own paths, which the temp-folder space gate will cover.
- Finish first-run setup.
- Test against a copy of the library or a small test folder first. Never let it write to the desktop app's library database.

**Phase 2: live backend stays put.** The desktop Aurral app (the AppImage, built-in server on 127.0.0.1:2875, `~/.config/Aurral/server/aurral.db`) stays untouched as the live backend. It holds the real library: 8,539 albums, 439 artists and about 61,600 tracks. No settings, data or files change while the fork is under test.

**Phase 3: role swap, once the fork is proven.** When the fork works in the test container:

- The fork container becomes production.
- The library moves over, either by migrating from a copy of the desktop app's database or by a full rescan of `/music/BigD`. Which one gets decided at swap time.
- The desktop app is retired: turn off "Run Aurral on this computer" and remove its login autostart. Its data stays in place as a rollback copy until the fork has run cleanly for a while.

**Swap checklist (to be filled in before Phase 3):** define what "proven working" means, take backups of both databases, check that the album and track counts match, and write down a rollback plan.

## Open questions

- ~~How the fork runs~~ Decided Dec 9, 2026: its own separate container (see Core fork requirements).
- ~~Default size limit~~ Decided Dec 9, 2026: no hardcoded default; the user sets the limit and free-space floor in the settings UI.
- Which email service sends account-removal notices?
- Plexamp requests: small request page, or a special "Requests" playlist?
- Clean-version purge: delete right after verify, or archive for N days first?
- Extra providers beyond the core set for the first build (so tokens can be lined up).

## Next steps

Done Dec 9, 2026 (uncommitted): credential encryption (`fork/db/providerSettings.ts`,
AES-256-GCM, write-only secrets); Metadata providers page with drag reorder, toggles,
credentials, Beets connection (executable / container exec wrapper / mount-only), path
mappings, schedule, version type; `beets:*` providers including installed-but-not-enabled;
outside index + Beets library sync; ID correction; path fix tool; Beets jobs
(`runBeetsJob`: 0600 overlay, query or `--pretend` dry-run preview, approval of that
preview, allowlisted runner, 0600 run log with masked secrets); the 7 core HTTP providers
(Discogs, Spotify, Deezer, AcoustID, Last.fm, cover art, LRCLIB) plus MusicBrainz;
catalog fallback with a fork.db cache (`GET /api/fork/catalog`); clean-version
stripping. Tests: `.tests/fork/`.

1. Install workspace deps on the Fedora box (`pnpm install`, needs approval) and run `pnpm run check` + `pnpm test` there (so far run on a box copy).
2. Upstream wiring for artist search/pages to call `resolveArtistCatalog` and accept fork-local artist IDs (the API exists; no upstream page calls it yet).
3. Per-track provider cascade for unmatched tracks (registry + `lookupTrack` exist; the cascade runner and review list are not built), which would also fill `fork_tracks` explicit flags for clean detection.
4. Use version type in download/release selection; per-artist/genre version type UI.
5. Run the path fix on a copy of the live database first, then live, when the user says so.

## User permissions for the library and monitoring (built Dec 18, 2026)

Settings > Users > **Default permissions** decides what a new account can do,
including SSO, proxy and approved-request sign-ins; existing users keep their
own permissions. The built-in defaults let a regular user browse the library,
use playlists, and add artists and albums, while deleting and monitoring
changes stay with admins.

- **Add artist** also puts an artist on the monitor list with the normal
  rules, and can turn monitoring on for an artist that is not monitored and
  has no custom rules.
- **Change or stop artist monitoring** is the admin-level switch for stopping
  monitoring, retuning it, editing monitoring rules, removing exclusions and
  changing album or track monitoring. Without it the monitoring menu only
  offers adding an unmonitored artist.

### What each monitoring permission allows

| Permission | On | Off |
| --- | --- | --- |
| **Add artist** | Add an artist and put them on the monitor list with the normal rules; also turn monitoring on for an existing artist that is unmonitored and has no custom rules. | Cannot add an artist or put anyone on the monitor list. |
| **Change or stop artist monitoring** | Stop monitoring, switch or edit monitoring rules, preview a plan, remove monitoring exclusions, and change album or track monitoring. | Can still add with **Add artist**, but cannot remove or retune monitoring. |

The add-versus-change split is fork behavior. Upstream uses the same
permission names, but the fork's artist route treats "add to the monitor list
with the default rules" as an **Add artist** action, while stopping or
retuning monitoring stays behind **Change or stop artist monitoring**. A
desktop or mobile client that bundles its own copy of the stock frontend can
show the older labels or omit the fork's add-only menu even when it is
connected to this server; use the server's web UI to see the fork labels.

Admins always have every permission. An admin can grant any of these to a
regular user, but the shipped defaults keep destructive and monitoring-change
abilities off. The defaults only affect non-admin accounts: an admin's role
grants everything, while the stored flags matter for everyone else.

## Song recognition, AcoustID and voice search (built Dec 18, 2026)

### Where the controls are

- **Song recognition:** the microphone button in the server UI's top header.
  It records for at most 30 seconds, checks the audio about every 5 seconds,
  and stops as soon as a song is recognized. The cap is an upper bound, not a
  target; no countdown is shown.
- **Voice search (Android app):** the microphone inside the search box. It
  uses Android's speech recognizer, not song recognition.
- **AcoustID:** Settings > **Metadata providers** > **AcoustID**. The keys
  live there and the provider can be turned off without deleting them.
- **ShazamKit:** no user-facing control; the Android hook is disabled.

### Short-clip song recognition

- **Engine:** [ShazamIO](https://github.com/shazamio/ShazamIO) (MIT), the
  open-source Shazam client. The Docker image installs it in a Python venv at
  `/opt/shazam` (set `SHAZAM_PYTHON` to use another interpreter).
- **Flow:** the client records with `MediaRecorder` and sends the audio so far
  to `POST /api/identify` every ~6 seconds. The server converts it to WAV with
  ffmpeg, recognizes it, and stops the recording on the first match.
- **Results:** on a match the dialog closes and the normal search results
  open with the identified title and artist. That is the same page as a manual
  search, so it shows the top results, the album, and whether the song is in
  the library or needs downloading. The exact match is also carried into a
  **Recognized** card above the results, so the song is visible even when no
  provider knows it.
- **Caveat:** this uses Shazam's private API, so it can break without notice
  and may be subject to Shazam's terms. It is a temporary workaround; the
  official ShazamKit path stays in the Android shell for later.

### AcoustID (full files)

AcoustID is a **full-file** fingerprint provider in the metadata cascade and
for Beets' `chroma` plugin. It helps match complete library files that arrive
untagged or mis-tagged.

It is not a Shazam-style song recognizer. AcoustID's own FAQ says the service
cannot identify short audio snippets; it was designed for full files. Testing
45, 60, 90 and 150 second excerpts of a known track returned nothing, while
the full file matched immediately. Do not point the microphone at AcoustID.

- **Application key** - register the application at
  [acoustid.org/new-application](https://acoustid.org/new-application). Use
  `Aurral` as the name and `0.3.0` as the version. This is the `client` key.
- **User key** - from [acoustid.org/api-key](https://acoustid.org/api-key).
  Optional today, required for lookups from **January 1, 2027**. Both keys can
  be short strings; length does not tell them apart.
- `fpcalc` must be on the server (`libchromaprint-tools` on Debian; the fork's
  Docker image already installs it).

### Voice search

Say a song or artist (for example "Crooked Smile by J Cole"). The transcript is
searched in the library and the first matching track starts playing. Naming an
album (for example "Flower Boy by Tyler the Creator") plays that album from
track one in track order and turns shuffle off, including a single-track
release. Spoken numbers are also tried as digits ("one of one" finds "1 of 1"),
and each variant's track results are scored instead of taking the first hit.
If nothing matches, the words are put in the search box.

Pasting a streaming link (YouTube Music, YouTube, Spotify, Apple Music and
the other services the link resolver knows) into the search box resolves it
instead of searching the URL text. An owned track opens its album; otherwise
the artist page opens (where provider catalogs are merged), with a normal
search as the last fallback.

### ShazamKit (optional, not enabled)

The Android shell has a ShazamKit integration point
(`packaging/android/app/src/main/java/org/aurral/app/identify/ShazamIdentifier.kt`),
but it is **disabled by default** (`ENABLED = false`). Using it requires an
Apple developer token, the ShazamKit Android AAR, and implementing the identify
call. It is the official alternative to the temporary ShazamIO workaround.

## Tailnet access and account requests for the Android app (built Dec 18, 2026)

### What it is

The Android app (`packaging/android/`, its own repository) can reach the fork
over a tailnet that is embedded in the app itself: Tailscale's userspace
library (`tsnet`) runs inside the process, so neither the Tailscale app nor a
system VPN is required. This section describes the server half: joining
people to the tailnet without hand-made keys, and letting them request an
account from the device.

### How the key automation works

1. A visitor enters a server address in the app and taps **Request tailnet
   access** (connect screen). The app calls the server's public
   `POST /api/fork/access-requests` with an optional email, note and device
   name, and receives a one-time poll token.
2. Every active admin gets an inbox item linking to Settings > Users.
3. An admin approves the request (Settings > Users > Tailnet access, or
   `POST /api/fork/access-requests/:id/approve`). The server then asks
   Tailscale's API, with the admin's own OAuth client, for a **single-use,
   pre-authorized, tagged auth key valid one hour**.
4. The app polls `GET /api/fork/access-requests/:token`; on approval it
   receives the key and the configured tailnet address **once**, joins the
   tailnet, and deletes the key. Subsequent launches reuse the saved node
   identity, so no key is needed again.
5. The person opens the server and requests an account on the sign-in page
   (see "Account requests" below).

Nothing personal is compiled into the APK: the server address, OAuth client,
tailnet name and tag are all settings of whichever server the app connects
to.

### Server setup (one time, per server)

- Tailscale admin console: create a **tag** (default `tag:aurral-client`) and
  an ACL granting that tag only the server's port (for example
  `tag:aurral-client -> tag:server:3001`). Keys can then never reach other
  services on the tailnet.
- Create an **OAuth client** with the `devices:core` write scope.
- In Settings > Users > **Tailnet access**: paste the client ID and secret
  (the secret is encrypted at rest and only ever shown as "Saved"), the
  tailnet name for the API (e.g. `example.com`), the address the app should
  open after joining (e.g. `http://100.x.y.z:3001`), and the tag.
- Expose the request endpoint publicly (Tailscale Funnel or a reverse proxy
  rule) - only `/api/fork/access-requests` needs to be reachable without a
  session; everything else stays private.

### Account requests

Visitors can request an account from the app or sign-in page
(`POST /api/auth/register-request`). The password is hashed on arrival; an
admin approves or denies under Settings > Users. With **Auto-approve accounts
from the tailnet** enabled, a request whose source address is a tailnet
address (100.64.0.0/10 or `fd7a:115c:a1e0::/48`) creates the account
immediately - the device was already approved to join. Requests from LAN or
public addresses still wait for an admin. The decision uses the socket
address, never a forwarded header.

### Security model

- Keys are single-use, pre-authorized, tagged, and expire after one hour.
- The OAuth secret is stored encrypted (AES-256-GCM, the settings key).
- The poll token is 32 random bytes; a key is handed out exactly once.
- The app stores the joined node identity in its private files and deletes
  the auth key as soon as the join succeeds.
- Exposing the request endpoint does not expose the server: it only creates a
  pending row an admin must approve.

### Using it with a stock (non-fork) server

The app works with any Aurral server: the address screen, sign-in, library
and playback are served by the server itself. On a stock server the fork-only
endpoints (`/api/fork/...`) are missing, so:

- The access-request flow is unavailable; the app shows the server's answer
  and the tailnet can still be joined with a manually supplied auth key
  (connect screen field) or by using the system Tailscale app.
- Auto-approval does not exist; account requests go through the server's
  normal admin approval.
- Everything else (the UI, the metadata the server provides) is unchanged.

The fork is what adds the automated key minting, the per-address entry
toggles and the admin panel.

### Walkthrough: setting up tailnet access end to end

Every address, ID and key below is a placeholder - use your own.

**1. Tailscale (admin console, once)**

- Install Tailscale on the server host and note its address:
  `tailscale ip -4` -> e.g. `100.64.0.10`.
- Access Controls (JSON editor): define the client tag and scope it:
  ```jsonc
  "tagOwners": { "tag:aurral-client": ["autogroup:admin"] },
  "grants": [
    { "src": ["tag:aurral-client"], "dst": ["100.64.0.10"], "ip": ["tcp:3001"] }
  ]
  ```
- Settings > OAuth clients: create one (description `aurral-app`) with
  **Devices > Core > Write** and **Keys > Auth Keys > Write**, tag
  `tag:aurral-client`. Copy the client ID (`k...`) and secret
  (`tskey-client-...`, shown once).

**2. Aurral server (Settings > Users > Tailnet access)**

| Field | Example | From |
|---|---|---|
| Tailnet name | `example.com` or `-` | Your tailnet; `-` = the credential's own |
| Address handed to the app | `http://100.64.0.10:3001` | `tailscale ip -4` + port |
| OAuth client ID / secret | `k...` / `tskey-client-...` | Step 1 |
| Client tag | `tag:aurral-client` | Step 1 |
| Auto-approve accounts from the tailnet | optional | Skips the second approval for tailnet devices |

**3. Approve**

- The phone requests access (connect screen > Request tailnet access).
- Settings > Users > Tailnet access lists it: **Approve** mints the key
  (single-use, tagged, one hour); **Deny** closes it.
- The app claims the key once, joins, deletes it, and opens the server.
- Then the person requests an account on the sign-in page (approved by an
  admin, or automatically with auto-approve).

**4. If the server is stock (no fork endpoints)**

There is no request endpoint, so the multi-step way is: create an auth key
in the console (Settings > Keys), share it, the person pastes it into the app
once - or use a domain address, or the system Tailscale app. Account creation
is admin-only on stock.

The app repo's `TAILNET.md` (github.com/HylosGod/aurral-android) has the
matching app-side walkthrough, sanitized template code and troubleshooting.

## Password recovery and maintenance email (built Dec 18, 2026)

### What it is

- **Email on the account**: "Need an account? Request one" on the sign-in
  page now requires an email address (trimmed and stored lowercase). It is
  used only to email a temporary password when an admin resets the account,
  and for occasional server maintenance notices. The form says so next to
  the field. When an admin approves the request, the email is copied onto
  the new user. Admin-created users may leave email blank, and an admin can
  add or change it under Settings > Users > (person) > Email.
- **Admin resets a password**: Settings > Users > (person) > **Forgot
  password?** > **Reset password** (needs a recent admin sign-in, like other
  sensitive user edits). The server:
  1. generates a random 14-character temporary password (no `0`/`O` or
     `1`/`l`/`I`, so it can be read aloud without mistakes);
  2. sets it as the account's password and marks the account **must choose a
     new password**;
  3. ends every session of that account everywhere;
  4. if SMTP is set up and the account has an email address, emails the
     temporary password to that address.
  The reset card always shows the temporary password and whether the email
  was sent. If no address is on file, email is not configured or sending
  fails, copy the temporary password from the card and give it to the person
  yourself - the forced change still applies.
- **Forced change on next sign-in**: signing in with the temporary password
  (on the web, or in the Android app) shows a full-screen **Choose a new
  password** page that cannot be skipped. The person enters the temporary
  password and their own new password twice (at least 8 characters, different
  from the temporary one). The server keeps that sign-in session, ends any
  other sessions of the account, clears the forced-change flag and loads
  Aurral signed in. The temporary password stops working.
- **Normal password change**: changing your own password from Settings still
  ends all of your sessions, as before; sign in again with the new one.
- **Maintenance notices**: Settings > Notifications > Email > **Maintenance
  notice** sends a subject and message to every active user who has an email
  address on file. The result reports how many were sent and how many
  failed. Use it for planned downtime or changes people must act on - not
  routine chatter.

### Mail server setup (on the server)

1. Open Settings > Notifications > **Email**.
2. Turn on **Use email** and fill in:
   - **Server address**: your SMTP host, for example `smtp.example.com`.
   - **Port**: `587` is the usual choice (plain connection upgraded with
     STARTTLS when the server offers it). Use `465` with **Implicit TLS**
     on for servers that require TLS from the start.
   - **Username** and **Password**: the mailbox login. Leave both blank only
     if your mail server allows sending without sign-in. If your provider
     has two-factor sign-in (Gmail, Fastmail, etc.), create an app password
     and use that.
   - **From address** (required): the address messages appear to come from,
     e.g. `aurral@example.com`. **From name** is optional.
3. Press **Save**.
4. Under **Test**, type your own address and press **Send test email**.
   **Done means:** the message arrives in your inbox. If it does not, the
   error shown under the button is the mail server's reply; correct the
   server, port, TLS or password and try again.

The SMTP password is encrypted at rest with the server's settings key and is
never sent back to any browser (the password field only reports that one is
saved). Email contents never include the server's secrets.

### Using it with a stock (non-fork) server

Stock Aurral has no **Email** settings page, no admin reset endpoint and no
forced-change flag, so none of these screens appear. The Android app still
connects and signs in normally; its forced-change detector is app-side and
simply never triggers on a stock server. On stock servers use the existing
password controls (or the server CLI) instead.

### Walkthrough: reset a forgotten password end to end

Every address and name below is a placeholder.

1. On the server, complete **Mail server setup** above and send a test email.
2. Settings > Users > pick the person (for example `alex`) > **Forgot
   password?** > **Reset password**. Confirm the recent-sign-in prompt if
   asked.
3. **Done means:** the card shows a temporary password and "Emailed: Yes" /
   "Sent to alex@example.com". (If it says No, share the temporary password
   on the card with them instead.)
4. Alex opens the server sign-in page or the Android app and signs in with
   that temporary password.
5. **Done means:** a **Choose a new password** page appears instead of the
   library. Alex enters the temporary password, then the new password twice,
   and presses **Save new password**.
6. **Done means:** Discover opens signed in. On the Android app, if Alex uses
   fingerprint unlock, the saved login has been replaced with the new
   password automatically (same username); the temporary password is never
   kept for fingerprint unlock.
7. Sign in again with the new password on another device to confirm; it
   works. The temporary password is rejected.

### Where it lives in the code

- Server: `backend/services/mail.ts` (SMTP settings, temp password, email
  content), migration `addPasswordRecovery` (adds `users.email`,
  `users.must_change_password`, `registration_requests.email`),
  `backend/routes/auth.ts` (request email, `mustChangePassword` in sign-in
  responses), `backend/routes/users.ts` (email fields, reset endpoint,
  forced-change handling in `POST /api/users/me/password`),
  `backend/routes/settings/index.ts` (`POST /api/settings/mail/test`,
  `POST /api/settings/maintenance-email`).
- Web UI: `frontend/src/pages/Login.tsx` (required email on account
  requests), `frontend/src/pages/ChangePassword.tsx` (forced-change screen),
  `frontend/src/App.tsx` (auth gate), `frontend/src/pages/Settings/sections/
  EmailDetail.tsx` and `UsersSection.tsx`/`users/UserPages.tsx`.
- Android: `AurralWebScreen.kt` detects the forced-change page and keeps the
  chosen new password in memory until the page moves on while signed in;
  `AurralApp.kt` then replaces the saved fingerprint login's password.
