# Beets connector (fork scaffold): bring your own Beets

Status (Dec 9, 2026, uncommitted): **discovery, Beets-backed providers and the
read-only library sync are built; tag-writing runs are still scaffold.** The fork
does not bundle, pin, or install Beets.

**Reusable core.** Every file in this folder imports only Node built-ins
(`node:fs`, `node:child_process`, `node:sqlite`, ...) and sibling files, plus
erased type-only imports from `../metadata/types.ts`. `index.ts` is the public
surface. The same code can be bundled into a stock Aurral API-1 plugin
(`plugins/<id>/index.js` + `manifest.json`, own Node process, built-ins
available). `.tests/fork/fork-beets-core.test.ts` fails if a file here imports
anything else.

## Model

- Anyone who downloads the fork brings **their own Beets**, built or installed
  however they like. the user's custom Beets build is built separately on his
  machine; nothing official or upstream is touched.
- Aurral only **connects** to that `beet` executable, **discovers** its version
  and loaded plugins, and drives it on a schedule. Aurral never writes the
  user's Beets config or library files directly.

## Pieces

| File                | Role                                                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `beetsConnector.ts` | Find `beet` (explicit setting -> PATH -> `~/.local/bin` -> venv setting); parse `beet version` (version + loaded plugins); optionally parse `beet config`.                                                                                                                     |
| `beetsConfig.ts`    | Build the Aurral-managed config **overlay** from UI selections, limited to discovered plugins; mask secrets in previews.                                                                                                                                                       |
| `scheduler.ts`      | Nightly window (default 03:00-05:00 local) or a chosen morning time; one job at a time; dry-run first.                                                                                                                                                                         |
| `runner.ts`         | `runReadOnlyBeet()`: `execFile` (no shell), timeout, output cap, allowlist `version`/`config`/`ls`/`export`/`stats` (refuses `-e`/`-o`). `runBeetsJob()` runs only allowlisted job kinds (`jobs.ts`) with `-c <overlay>`, no shell, streams to a 0600 log with secrets masked. |
| `pluginCatalog.ts`  | What each Beets plugin adds (source / enrichment / cleanup / utility / unknown); decides which become `beets:<plugin>` providers.                                                                                                                                              |
| `libraryReader.ts`  | Read `library.db` read-only (`node:sqlite`, `readOnly`, `query_only`, id-keyed batches); fallback `beet export -f jsonlines` / `beet ls -f`.                                                                                                                                   |
| `syncPlan.ts`       | Pure preview diff: adds / changes / removes, matched by path then recording MBID; plan hash; path mappings.                                                                                                                                                                    |
| `index.ts`          | Public surface of the core.                                                                                                                                                                                                                                                    |

## Discovery

`beet version` prints e.g.

```
beets version 2.5.1
Python version 3.13.1
plugins: chroma, fetchart, musicbrainz
```

The plugin list is what Beets **loaded**, i.e. enabled in the user's config.
The settings UI offers only those plugins (plus plugins the user enables
themselves). `beet config` can be read as an optional cross-check.

## Overlay, not overwrite

Aurral writes its own `overlay.yaml` in the fork data dir and passes
`beet -c <overlay> ...`. Beets reads the user's config first, then applies the
`-c` file on top, so only the keys Aurral sets change, and only for runs Aurral
starts. The user's own `config.yaml` is never modified.

Beets replaces list values instead of merging them, so the overlay's `plugins:`
is the user's configured list plus the plugins turned on in Aurral.

## Safety

- Dry run (`--pretend`) is the default for new selections; the user approves before a real run.
- One job at a time (unique index on running rows in `fork_beets_runs`).
- Every run writes a log file and a summary row; failures are visible on the settings page.
