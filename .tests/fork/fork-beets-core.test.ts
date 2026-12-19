import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vite-plus/test";
import {
  DEFAULT_BEETS_CONNECTOR_SETTINGS,
  assertReadOnlyBeetArgs,
  describeBeetsPlugin,
  discoverBeets,
  mapPath,
  parseBeetConfigPlugins,
  parseBeetConfigScalar,
  parseBeetVersionOutput,
  planOutsideIndexSync,
  providerPlugins,
  readBeetsLibraryDb,
  readBeetsLibraryViaCli,
  type BeetsItem,
  type ExecFn,
} from "../../backend/fork/beets/index.ts";
import { parseBeetLsOutput, parseBeetsDuration } from "../../backend/fork/beets/libraryReader.ts";
import { fakeBeetExecutable, makeTempDir, writeBeetsLibrary } from "./beetsFixture.ts";

const VERSION_OUT =
  "beets version 2.5.1\nPython version 3.13.1\nplugins: chroma, discogs, fetchart, lastgenre, lyrics, musicbrainz, web, ftintitle, mycustomsource\n";

test("parses beet version and beet config", () => {
  const probe = parseBeetVersionOutput(VERSION_OUT);
  assert.equal(probe.version, "2.5.1");
  assert.equal(probe.pythonVersion, "3.13.1");
  assert.deepEqual(probe.plugins.slice(0, 3), ["chroma", "discogs", "fetchart"]);
  const config =
    "directory: ~/Music\nlibrary: /data/beets/library.db\nplugins:\n  - fetchart\n  - lyrics\nimport:\n  move: no\n";
  assert.equal(parseBeetConfigScalar(config, "library"), "/data/beets/library.db");
  assert.equal(parseBeetConfigScalar(config, "directory"), "~/Music");
  assert.deepEqual(parseBeetConfigPlugins(config), ["fetchart", "lyrics"]);
  assert.deepEqual(parseBeetConfigPlugins("plugins: [a, 'b']\n"), ["a", "b"]);
});

test("only read-only Beets commands are allowed", () => {
  for (const args of [
    ["version"],
    ["config"],
    ["ls", "-f", "$path"],
    ["-c", "/x.yaml", "export", "-f", "jsonlines"],
    ["stats"],
  ]) {
    assert.doesNotThrow(() => assertReadOnlyBeetArgs(args), args.join(" "));
  }
  for (const args of [
    ["import", "/music"],
    ["modify", "title=x"],
    ["write"],
    ["update"],
    ["move"],
    ["remove"],
    ["mbsync"],
    ["fetchart"],
    ["config", "-e"],
    ["config", "--edit"],
    ["export", "-o", "/tmp/out.json"],
    ["-c", "version", "import"],
    [],
  ]) {
    assert.throws(() => assertReadOnlyBeetArgs(args), /Refusing/, args.join(" "));
  }
});

test("discoverBeets runs only version and config, through the injected exec", async () => {
  const dir = makeTempDir();
  const beetPath = fakeBeetExecutable(dir);
  const calls: string[][] = [];
  const exec: ExecFn = async (_file, args) => {
    calls.push([...args]);
    if (args.includes("version")) return { stdout: VERSION_OUT, stderr: "" };
    return {
      stdout: "library: /srv/beets/library.db\ndirectory: /mnt/music\nplugins: [fetchart]\n",
      stderr: "",
    };
  };
  const settings = { ...DEFAULT_BEETS_CONNECTOR_SETTINGS, beetPath, readEffectiveConfig: true };
  const result = await discoverBeets(settings, { exec, env: { PATH: "" } });
  assert.equal(result.error, null);
  assert.equal(result.location?.foundVia, "setting");
  assert.equal(result.libraryDbPath, "/srv/beets/library.db");
  assert.equal(result.musicDirectory, "/mnt/music");
  assert.deepEqual(calls, [["version"], ["config"]]);

  const missing = await discoverBeets(
    { ...DEFAULT_BEETS_CONNECTOR_SETTINGS, beetPath: join(dir, "nope") },
    { exec, env: { PATH: "", HOME: dir } },
  );
  assert.equal(missing.location === null || missing.location.foundVia !== "setting", true);
});

test("plugin catalog: sources, enrichment and unknown plugins become providers; utilities don't", () => {
  const loaded = parseBeetVersionOutput(VERSION_OUT).plugins;
  const names = providerPlugins(loaded).map((info) => info.name);
  assert.deepEqual(names, [
    "chroma",
    "discogs",
    "fetchart",
    "lastgenre",
    "lyrics",
    "musicbrainz",
    "mycustomsource",
  ]);
  assert.equal(describeBeetsPlugin("web").kind, "utility");
  assert.equal(describeBeetsPlugin("ftintitle").kind, "cleanup");
  assert.equal(describeBeetsPlugin("mycustomsource").kind, "unknown");
  assert.equal(describeBeetsPlugin("toString").kind, "unknown");
});

test("reads a Beets library.db read-only, in batches, without changing the file", () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "library.db");
  writeBeetsLibrary(dbPath, [
    {
      id: 1,
      path: "/mnt/music/A/a.flac",
      title: "A",
      artist: "Art",
      album: "Alb",
      mb_trackid: "rec-1",
      data_source: "MusicBrainz",
    },
    { id: 2, path: "/mnt/music/B/b.mp3", title: "B", artist: "Art", album: "Alb", length: 61 },
    { id: 3, path: "/mnt/music/C/ç.mp3", title: "C", artist: "Art", album: "Alb" },
  ]);
  const before = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
  const { items, via } = readBeetsLibraryDb(dbPath, { batchSize: 2 });
  const after = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
  assert.equal(via, "sqlite");
  assert.equal(items.length, 3);
  assert.equal(items[0]?.identified, true);
  assert.equal(items[1]?.identified, false);
  assert.equal(items[1]?.durationMs, 61_000);
  assert.equal(items[2]?.path, "/mnt/music/C/ç.mp3");
  assert.equal(before, after);
  assert.deepEqual(readdirSync(dir).sort(), ["library.db"]);
  assert.throws(() => readBeetsLibraryDb(join(dir, "missing.db")));
});

test("CLI fallback parses beet ls and beet export output", async () => {
  assert.equal(parseBeetsDuration("3:05"), 185_000);
  assert.equal(parseBeetsDuration("1:00:00"), 3_600_000);
  const line = [
    "7",
    "/m/x.flac",
    "X",
    "Art",
    "",
    "Art",
    "Alb",
    "02",
    "01",
    "2001",
    "3:00",
    "rec-7",
    "",
    "",
    "",
    "",
    "",
    "MusicBrainz",
  ].join("\u001f");
  const parsed = parseBeetLsOutput(`${line}\nbroken line\n`);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.items[0]?.trackNumber, 2);

  const dir = makeTempDir();
  const location = { path: fakeBeetExecutable(dir), foundVia: "setting" as const };
  const seen: string[][] = [];
  const exec: ExecFn = async (_file, args) => {
    seen.push([...args]);
    return {
      stdout: `${JSON.stringify({ id: 9, path: "/m/y.flac", title: "Y", mb_trackid: "rec-9", length: "4:00" })}\n`,
      stderr: "",
    };
  };
  const result = await readBeetsLibraryViaCli(
    location,
    DEFAULT_BEETS_CONNECTOR_SETTINGS,
    ["export"],
    { exec },
  );
  assert.equal(result.via, "export");
  assert.equal(result.items[0]?.durationMs, 240_000);
  assert.equal(seen[0]?.[0], "export");
  const viaLs = await readBeetsLibraryViaCli(location, DEFAULT_BEETS_CONNECTOR_SETTINGS, [], {
    exec,
  });
  assert.equal(viaLs.via, "ls");
  assert.equal(seen[1]?.[0], "ls");
});

const item = (path: string, patch: Partial<BeetsItem> = {}): BeetsItem => ({
  sourceItemId: path,
  path,
  title: "T",
  artist: "A",
  artistCredit: null,
  albumArtist: "A",
  album: "Al",
  trackNumber: 1,
  discNumber: 1,
  year: 2020,
  durationMs: 1000,
  recordingMbid: null,
  releaseMbid: null,
  releaseTrackMbid: null,
  releaseGroupMbid: null,
  artistMbid: null,
  albumArtistMbid: null,
  dataSource: null,
  identified: false,
  flex: {},
  albumFields: {},
  ...patch,
});

test("sync plan: adds, changes, moves by recording ID, removes, newly identified", () => {
  const previous = [
    item("/m/keep.flac"),
    item("/m/fixme.flac"),
    item("/m/old-name.flac", { recordingMbid: "rec-move", identified: true }),
    item("/m/gone.flac"),
  ];
  const next = [
    item("/m/keep.flac"),
    item("/m/fixme.flac", {
      recordingMbid: "rec-fix",
      dataSource: "MusicBrainz",
      identified: true,
    }),
    item("/m/new-name.flac", { recordingMbid: "rec-move", identified: true }),
    item("/m/new.flac", { recordingMbid: "rec-new", identified: true }),
  ];
  const plan = planOutsideIndexSync(previous, next);
  assert.deepEqual(
    plan.adds.map((entry) => entry.path),
    ["/m/new.flac"],
  );
  assert.deepEqual(
    plan.removes.map((entry) => entry.path),
    ["/m/gone.flac"],
  );
  assert.equal(plan.summary.moves, 1);
  const moved = plan.changes.find((entry) => entry.fromPath === "/m/old-name.flac");
  assert.equal(moved?.path, "/m/new-name.flac");
  const fixed = plan.changes.find((entry) => entry.path === "/m/fixme.flac");
  assert.equal(fixed?.becomesIdentified, true);
  assert.equal(plan.summary.unchanged, 1);
  assert.equal(plan.summary.newlyIdentified, 2);
  assert.equal(planOutsideIndexSync(previous, next).hash, plan.hash);
  assert.notEqual(planOutsideIndexSync(previous, next.slice(1)).hash, plan.hash);
});

test("path mappings rewrite the longest matching prefix only", () => {
  const mappings = [
    { from: "/mnt/music", to: "/music" },
    { from: "/mnt/music/BigD", to: "/music/BigD" },
  ];
  assert.equal(mapPath("/mnt/music/BigD/a.flac", mappings), "/music/BigD/a.flac");
  assert.equal(mapPath("/mnt/music/x.flac", mappings), "/music/x.flac");
  assert.equal(mapPath("/mnt/musicians/x.flac", mappings), "/mnt/musicians/x.flac");
});

test("the Beets core is self-contained: Node built-ins and sibling files only", () => {
  const dir = join(import.meta.dirname, "../../backend/fork/beets");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const match of source.matchAll(
      /^(import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms,
    )) {
      const [, , typeOnly, specifier = ""] = match;
      const allowed =
        specifier.startsWith("node:") ||
        /^\.\/[\w.]+\.ts$/.test(specifier) ||
        (typeOnly !== undefined && specifier === "../metadata/types.ts");
      assert.ok(allowed, `${file} imports ${specifier}`);
    }
  }
});

test("no reachable beet: plugins come from the user's config file, read-only, with a warning", async () => {
  const dir = makeTempDir();
  const configPath = join(dir, "config.yaml");
  const yaml = [
    "directory: /mnt/music/BigD",
    "library: /beets/config/library.db",
    "plugins:",
    "  - musicbrainz   # comment",
    "  - chroma",
    "  - deezer",
    "  - bandcamp",
    "  - duplicates",
    "  - fetchart",
    "  - info",
    "",
  ].join("\n");
  writeFileSync(configPath, yaml);
  const exec: ExecFn = async () => {
    throw new Error("must not spawn");
  };
  const result = await discoverBeets(
    {
      ...DEFAULT_BEETS_CONNECTOR_SETTINGS,
      beetPath: join(dir, "missing-beet"),
      userConfigPath: configPath,
    },
    { exec, env: { PATH: "" } },
  );
  assert.equal(result.location, null);
  assert.equal(result.error, null);
  assert.deepEqual(result.probe?.plugins, [
    "musicbrainz",
    "chroma",
    "deezer",
    "bandcamp",
    "duplicates",
    "fetchart",
    "info",
  ]);
  assert.equal(result.libraryDbPath, "/beets/config/library.db");
  assert.match(result.probe?.warnings[0] ?? "", /aren't confirmed loaded/);
  assert.equal(readFileSync(configPath, "utf8"), yaml);
  assert.deepEqual(
    providerPlugins(result.probe?.plugins ?? []).map((info) => info.name),
    ["musicbrainz", "chroma", "deezer", "bandcamp", "fetchart"],
  );
});

test("Beets 2.15 schema: data_source comes from item_attributes", () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "library.db");
  writeBeetsLibrary(
    dbPath,
    [
      { id: 1, path: "/m/deezer.flac", title: "D", artist: "A", album: "X", data_source: "Deezer" },
      { id: 2, path: "/m/asis.flac", title: "N", artist: "A", album: "X" },
      { id: 3, path: "/m/mb.flac", title: "M", artist: "A", album: "X", mb_trackid: "rec-3" },
    ],
    { flexDataSource: true },
  );
  const { items } = readBeetsLibraryDb(dbPath, { batchSize: 2 });
  assert.deepEqual(
    items.map((entry) => [entry.path, entry.dataSource, entry.identified]),
    [
      ["/m/deezer.flac", "Deezer", true],
      ["/m/asis.flac", null, false],
      ["/m/mb.flac", null, true],
    ],
  );
});
