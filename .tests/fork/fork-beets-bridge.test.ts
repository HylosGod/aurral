import assert from "node:assert/strict";
import { join } from "node:path";
import Database from "better-sqlite3";
import { test } from "vite-plus/test";
import { buildBeetsOverlay } from "../../backend/fork/beets/beetsConfig.ts";
import type { MetadataProvider, ProviderSettings } from "../../backend/fork/metadata/types.ts";
import type { BeetsDiscovery } from "../../backend/fork/beets/index.ts";
import { migrateForkDb } from "../../backend/fork/db/forkDb.ts";
import {
  createProviderSettingsStore,
  type Cipher,
} from "../../backend/fork/db/providerSettingsStore.ts";
import { createProviderRegistry } from "../../backend/fork/metadata/index.ts";
import { CORE_PROVIDERS } from "../../backend/fork/metadata/providers/index.ts";
import {
  applyBeetsSync,
  previewBeetsSync,
  StalePreviewError,
} from "../../backend/fork/outsideIndex/beetsSync.ts";
import { runNightlyBeetsSync } from "../../backend/fork/outsideIndex/nightly.ts";
import {
  DEFAULT_BEETS_SOURCE_SETTINGS,
  isIdentifiedByOutsideIndex,
  listEntries,
  partitionByOutsideIdentification,
  readBeetsSource,
  updateBeetsSource,
  autoEnableOnce,
} from "../../backend/fork/outsideIndex/store.ts";
import { applyBeetsDiscovery } from "../../backend/fork/service.ts";
import { makeTempDir, writeBeetsLibrary } from "./beetsFixture.ts";

const testCipher: Cipher = {
  encrypt: (plain) => `TEST_ENC:${Buffer.from(plain).toString("base64")}`,
  decrypt: (stored) =>
    stored.startsWith("TEST_ENC:") ? Buffer.from(stored.slice(9), "base64").toString() : null,
};

function forkDb() {
  const db = new Database(":memory:");
  migrateForkDb(db);
  return db;
}

const discovery = (plugins: string[], notEnabled: string[] = []): BeetsDiscovery => ({
  mode: "auto",
  location: null,
  probe: { version: "2.5.1", plugins, pythonVersion: "3.13", warnings: [] },
  configuredPlugins: [],
  disabledPlugins: [],
  installed: { installed: [...plugins, ...notEnabled], notEnabled, via: [], warnings: [] },
  libraryDbPath: null,
  musicDirectory: null,
  beetsLibraryDbPath: null,
  beetsMusicDirectory: null,
  checkedAt: 0,
  error: null,
});

test("Beets plugins become disabled `beets:*` providers next to the unchanged core set", () => {
  const db = forkDb();
  const store = createProviderSettingsStore(db, testCipher);
  const registry = createProviderRegistry(store.read);
  applyBeetsDiscovery(
    registry,
    discovery(["musicbrainz", "discogs", "fetchart", "web", "mycustomsource"]),
  );
  const listed = registry.list();
  const ids = listed.map(({ provider }) => provider.id);
  assert.deepEqual(
    ids.slice(0, 8),
    CORE_PROVIDERS.map((provider) => provider.id),
  );
  assert.deepEqual(ids.slice(8), [
    "beets:musicbrainz",
    "beets:discogs",
    "beets:fetchart",
    "beets:mycustomsource",
  ]);
  for (const { provider, settings } of listed) {
    const core = CORE_PROVIDERS.find((entry) => entry.id === provider.id);
    if (core) assert.equal(settings.enabled, core.defaults.enabled, provider.id);
    else assert.equal(settings.enabled, false, provider.id);
  }
  // Beets providers are never queried live.
  assert.equal(
    registry.active("artistSearch").some(({ provider }) => provider.id.startsWith("beets:")),
    false,
  );

  // Rediscovery replaces the Beets group only.
  applyBeetsDiscovery(registry, discovery(["lyrics"]));
  assert.deepEqual(
    registry
      .list()
      .map(({ provider }) => provider.id)
      .slice(8),
    ["beets:lyrics"],
  );
  applyBeetsDiscovery(registry, discovery([]));
  assert.equal(registry.list().length, 8);
});

test("enabling a Beets provider adds its plugin to the Beets overlay; credentials are encrypted at rest", () => {
  const db = forkDb();
  const store = createProviderSettingsStore(db, testCipher);
  const registry = createProviderRegistry(store.read);
  applyBeetsDiscovery(registry, discovery(["fetchart", "discogs"]));
  const fetchart = registry.get("beets:fetchart");
  assert.ok(fetchart);
  store.write(fetchart.id, { enabled: true }, fetchart.defaults);
  const discogs = registry.get("discogs");
  assert.ok(discogs);
  store.write(
    "discogs",
    { enabled: true, credentials: { token: "secret-token-value" } },
    discogs.defaults,
  );

  const raw = db
    .prepare(
      "SELECT credentials_encrypted FROM fork_provider_settings WHERE provider_id = 'discogs'",
    )
    .get();
  assert.ok(!JSON.stringify(raw).includes("secret-token-value"));
  assert.equal(store.read("discogs")?.credentials.token, "secret-token-value");
  store.write("discogs", { credentials: { token: null } }, discogs.defaults);
  assert.equal(store.read("discogs")?.credentials.token, undefined);

  const { overlay } = buildBeetsOverlay({
    providers: registry.list(),
    selections: { enabledSteps: [] },
    discoveredPlugins: ["fetchart", "discogs"],
    userPlugins: [],
  });
  assert.ok(overlay.plugins?.includes("fetchart"));
});

test("overlay maps every beets provider block and merges library re-imports across all sources", () => {
  const beets = (id: string, plugin: string): MetadataProvider => ({
    id,
    displayName: id,
    description: "",
    capabilities: [],
    requiredCredentials: [],
    defaults: { enabled: true, priority: 1 },
    beetsPlugins: [plugin],
    origin: "beets",
  });
  const settings = (options: Record<string, unknown>): ProviderSettings => ({
    enabled: true,
    priority: 1,
    credentials: {},
    options,
  });
  const { overlay } = buildBeetsOverlay({
    providers: [
      { provider: beets("beets:bandcamp", "bandcamp"), settings: settings({ search_max: 3 }) },
      { provider: beets("beets:beatport4", "beatport4"), settings: settings({ genres: "sub" }) },
    ],
    selections: { enabledSteps: [], mergeDuplicates: true },
    discoveredPlugins: ["bandcamp", "beatport4"],
    userPlugins: ["musicbrainz", "bandcamp", "beatport4"],
  });
  assert.deepEqual(overlay.bandcamp, { search_max: 3 });
  assert.deepEqual(overlay.beatport4, { genres: "sub" });
  assert.equal((overlay.import as Record<string, unknown>).duplicate_action, "merge");
  assert.deepEqual(overlay.plugins, ["bandcamp", "beatport4", "musicbrainz"]);
});

test("outside index: preview, apply, rename by recording ID, stale preview refused, identified tracks skipped", async () => {
  const db = forkDb();
  const dir = makeTempDir();
  const libraryDbPath = join(dir, "library.db");
  writeBeetsLibrary(libraryDbPath, [
    {
      id: 1,
      path: "/mnt/music/A/one.flac",
      title: "One",
      artist: "A",
      album: "X",
      mb_trackid: "rec-1",
      data_source: "MusicBrainz",
    },
    { id: 2, path: "/mnt/music/A/two.flac", title: "Two", artist: "A", album: "X" },
  ]);
  updateBeetsSource(db, {
    enabled: true,
    settings: {
      ...DEFAULT_BEETS_SOURCE_SETTINGS,
      libraryDbPath,
      pathMappings: [{ from: "/mnt/music", to: "/music" }],
    },
  });
  const deps = { discovery: discovery([]) };

  const first = await previewBeetsSync(db, deps);
  assert.equal(first.summary.adds, 2);
  assert.equal(listEntries(db, "beets").length, 0, "preview writes nothing");
  await applyBeetsSync(db, first.hash, deps);
  assert.equal(listEntries(db, "beets").length, 2);
  assert.equal(isIdentifiedByOutsideIndex(db, { path: "/music/A/one.flac" }), true);
  assert.equal(isIdentifiedByOutsideIndex(db, { path: "/music/A/two.flac" }), false);

  // Beets renames one file and identifies the other.
  writeBeetsLibrary(libraryDbPath, [
    {
      id: 1,
      path: "/mnt/music/A/01 One.flac",
      title: "One",
      artist: "A",
      album: "X",
      mb_trackid: "rec-1",
      data_source: "MusicBrainz",
    },
    {
      id: 2,
      path: "/mnt/music/A/two.flac",
      title: "Two",
      artist: "A",
      album: "X",
      mb_trackid: "rec-2",
      data_source: "MusicBrainz",
    },
  ]);
  const second = await previewBeetsSync(db, deps);
  assert.equal(second.summary.moves, 1);
  assert.equal(second.summary.adds, 0);
  assert.equal(second.summary.removes, 0);
  assert.equal(second.summary.newlyIdentified, 1);
  await assert.rejects(applyBeetsSync(db, first.hash, deps), StalePreviewError);
  await applyBeetsSync(db, second.hash, deps);
  const paths = listEntries(db, "beets")
    .map((entry) => entry.path)
    .sort();
  assert.deepEqual(paths, ["/music/A/01 One.flac", "/music/A/two.flac"]);
  assert.equal(isIdentifiedByOutsideIndex(db, { recordingMbid: "rec-2" }), true);
  const { pending, identified } = partitionByOutsideIdentification(db, [
    { path: "/music/A/two.flac" },
    { path: "/music/other.flac" },
  ]);
  assert.equal(identified.length, 1);
  assert.equal(pending.length, 1);

  // Switching the source off means nothing counts as identified by it.
  updateBeetsSource(db, { enabled: false });
  assert.equal(isIdentifiedByOutsideIndex(db, { recordingMbid: "rec-2" }), false);
  await assert.rejects(applyBeetsSync(db, second.hash, deps));
});

test("auto-enable happens once; the user's off switch sticks", () => {
  const db = forkDb();
  readBeetsSource(db);
  assert.equal(autoEnableOnce(db), true);
  assert.equal(readBeetsSource(db).enabled, true);
  updateBeetsSource(db, { enabled: false });
  assert.equal(autoEnableOnce(db), false);
  assert.equal(readBeetsSource(db).enabled, false);
});

test("nightly hook previews once inside the window and never applies unless autoApply", async () => {
  const db = forkDb();
  const dir = makeTempDir();
  const libraryDbPath = join(dir, "library.db");
  writeBeetsLibrary(libraryDbPath, [
    { id: 1, path: "/m/a.flac", title: "A", artist: "A", album: "A" },
  ]);
  const discover = async () => discovery([]);
  assert.deepEqual(await runNightlyBeetsSync(db, new Date(2026, 11, 10, 3, 30), discover), {
    ran: false,
    reason: "off",
  });
  updateBeetsSource(db, {
    enabled: true,
    settings: { ...DEFAULT_BEETS_SOURCE_SETTINGS, libraryDbPath },
  });
  assert.deepEqual(await runNightlyBeetsSync(db, new Date(2026, 11, 10, 12, 0), discover), {
    ran: false,
    reason: "outsideWindow",
  });
  const ran = await runNightlyBeetsSync(db, new Date(2026, 11, 10, 3, 30), discover);
  assert.equal(ran.ran && ran.applied, false);
  assert.equal(listEntries(db, "beets").length, 0);
  assert.deepEqual(await runNightlyBeetsSync(db, new Date(2026, 11, 10, 4, 0), discover), {
    ran: false,
    reason: "alreadyRanToday",
  });
  updateBeetsSource(db, {
    settings: { ...DEFAULT_BEETS_SOURCE_SETTINGS, libraryDbPath, autoApply: true },
  });
  const applied = await runNightlyBeetsSync(db, new Date(2026, 11, 11, 3, 10), discover);
  assert.equal(applied.ran && applied.applied, true);
  assert.equal(listEntries(db, "beets").length, 1);
});
