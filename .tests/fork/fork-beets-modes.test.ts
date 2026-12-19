// Beets access modes (executable, wrapper script, container exec, mount-only),
// plugin discovery, the jobs allowlist and runBeetsJob. Every Beets process is
// faked; nothing here runs a real `beet`.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vite-plus/test";
import {
  DEFAULT_BEETS_CONNECTOR_SETTINGS,
  discoverBeets,
  parseBeetConfigList,
  parseBeetConfigPlugins,
  probeInstalledPlugins,
  scanBeetsplugFolders,
  toContainerPath,
  toHostPath,
  type BeetsConnectorSettings,
} from "../../backend/fork/beets/beetsConnector.ts";
import { toYaml, writeOverlayFile } from "../../backend/fork/beets/beetsConfig.ts";
import {
  assertJobArgs,
  BEETS_JOB_KINDS,
  BeetsJobError,
  buildBeetArgs,
  previewArgs,
} from "../../backend/fork/beets/jobs.ts";
import {
  runBeetsJob,
  runReadOnlyBeet,
  type ExecFn,
  type SpawnFn,
} from "../../backend/fork/beets/runner.ts";
import { makeTempDir } from "./beetsFixture.ts";

// Same shape as a real Beets 2.15 config: zero-indent plugin list, container paths.
const CONFIG = `configs: []
directory: /mnt/music/BigD
# --------------- Main ---------------

library: /beets/config/library.db
import:
    copy: no
    move: no
plugins:
- musicbrainz
- chroma
- deezer
- fetchart
- lastgenre # genres
disabled_plugins: []
lastgenre:
    count: 3
`;

const VERSION_OUT =
  "beets version 2.15.0\nPython version 3.12.3\nplugins: chroma, deezer, fetchart, lastgenre, musicbrainz\n";

const settings = (patch: Partial<BeetsConnectorSettings>): BeetsConnectorSettings => ({
  ...DEFAULT_BEETS_CONNECTOR_SETTINGS,
  ...patch,
});

function executable(dir: string, name: string) {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 1\n");
  chmodSync(file, 0o755);
  return file;
}

function recordingExec(outputs: Record<string, string>) {
  const calls: { file: string; args: string[] }[] = [];
  const exec: ExecFn = (file, args) => {
    calls.push({ file, args: [...args] });
    const key = args.filter((arg) => !arg.startsWith("-") && !arg.includes(",")).at(-1) ?? "";
    const stdout = outputs[key];
    if (stdout === undefined) return Promise.reject(new Error(`unexpected ${args.join(" ")}`));
    return Promise.resolve({ stdout, stderr: "" });
  };
  return { exec, calls };
}

test("plugin lists parse at any indent, inline or as words; comments are ignored", () => {
  assert.deepEqual(parseBeetConfigPlugins(CONFIG), [
    "musicbrainz",
    "chroma",
    "deezer",
    "fetchart",
    "lastgenre",
  ]);
  assert.deepEqual(parseBeetConfigList(CONFIG, "disabled_plugins"), []);
  assert.deepEqual(parseBeetConfigPlugins("plugins: [discogs, fetchart]\n"), [
    "discogs",
    "fetchart",
  ]);
  assert.deepEqual(parseBeetConfigPlugins("plugins: discogs fetchart\n"), ["discogs", "fetchart"]);
  assert.deepEqual(parseBeetConfigPlugins("plugins:\n    - a\n    - b\nother: 1\n"), ["a", "b"]);
});

test("container mode runs `<runtime> exec <name> beet` and maps container paths to the host", async () => {
  const bin = makeTempDir("fork-bin-");
  const podman = executable(bin, "podman");
  const { exec, calls } = recordingExec({ version: VERSION_OUT, config: CONFIG });
  const result = await discoverBeets(
    settings({
      mode: "container",
      containerName: "plex",
      readEffectiveConfig: true,
      containerPathMappings: [{ from: "/beets/config", to: "/mnt/big_d/Beets/config" }],
    }),
    { exec, env: { PATH: bin } },
  );
  assert.equal(result.error, null);
  assert.equal(result.location?.path, podman);
  assert.equal(result.location?.container, "plex");
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ["exec", "plex", "beet", "version"],
      ["exec", "plex", "beet", "config"],
    ],
  );
  assert.equal(result.probe?.version, "2.15.0");
  assert.equal(result.libraryDbPath, "/mnt/big_d/Beets/config/library.db");
  assert.equal(result.beetsLibraryDbPath, "/beets/config/library.db");
  assert.equal(result.musicDirectory, "/mnt/music/BigD");
  assert.equal(
    toContainerPath("/mnt/big_d/Beets/config/x.yaml", [
      { from: "/beets/config", to: "/mnt/big_d/Beets/config" },
    ]),
    "/beets/config/x.yaml",
  );
  assert.equal(
    toHostPath("/elsewhere/a", [{ from: "/beets/config", to: "/mnt/big_d/Beets/config" }]),
    "/elsewhere/a",
  );
});

test("container mode without a runtime on PATH reports a clear error", async () => {
  const result = await discoverBeets(settings({ mode: "container", containerName: "plex" }), {
    env: { PATH: makeTempDir("fork-empty-") },
    exec: () => Promise.reject(new Error("must not run")),
  });
  assert.equal(result.location, null);
  assert.match(result.error ?? "", /Container mode/);
});

test('a wrapper script (e.g. `podman exec plex beet "$@"`) works as the beet path', async () => {
  const dir = makeTempDir("fork-wrap-");
  const wrapper = executable(dir, "beet-plex");
  const { exec, calls } = recordingExec({ version: VERSION_OUT });
  const result = await discoverBeets(settings({ mode: "executable", beetPath: wrapper }), {
    exec,
    env: { PATH: "" },
  });
  assert.equal(result.location?.path, wrapper);
  assert.equal(result.location?.foundVia, "setting");
  assert.deepEqual(calls[0]?.args, ["version"]);
  assert.deepEqual(result.probe?.plugins, [
    "chroma",
    "deezer",
    "fetchart",
    "lastgenre",
    "musicbrainz",
  ]);
});

test("mount-only mode reads config.yaml and falls back to <dir>/library.db; runs nothing", async () => {
  const dir = makeTempDir("fork-mount-");
  writeFileSync(join(dir, "config.yaml"), CONFIG);
  writeFileSync(join(dir, "library.db"), "");
  const result = await discoverBeets(settings({ mode: "mountOnly", mountConfigDir: dir }), {
    exec: () => Promise.reject(new Error("must not run")),
  });
  assert.equal(result.error, null);
  assert.equal(result.location, null);
  assert.equal(result.libraryDbPath, join(dir, "library.db"));
  assert.deepEqual(result.probe?.plugins, [
    "musicbrainz",
    "chroma",
    "deezer",
    "fetchart",
    "lastgenre",
  ]);
  assert.match(result.probe?.warnings[0] ?? "", /Mount-only/);
  const missing = await discoverBeets(
    settings({ mode: "mountOnly", mountConfigDir: join(dir, "nope") }),
  );
  assert.match(missing.error ?? "", /no config.yaml/);
});

test("installed-but-disabled plugins: beetsplug folder scan and the -p probe", async () => {
  const listing: Record<string, string[]> = {
    "/venv/lib": ["python3.12"],
    "/venv/lib/python3.12/site-packages/beetsplug": [
      "discogs.py",
      "lastgenre",
      "__init__.py",
      "_utils.py",
      "fetchart.py",
    ],
  };
  assert.deepEqual(
    scanBeetsplugFolders("/venv", (dir) => listing[dir] ?? []),
    ["discogs", "fetchart", "lastgenre"],
  );

  const location = {
    path: "/usr/bin/podman",
    foundVia: "container" as const,
    prefixArgs: ["exec", "plex", "beet"],
  };
  const seen: string[][] = [];
  const exec: ExecFn = (_file, args) => {
    seen.push([...args]);
    const names = args[args.indexOf("-p") + 1] ?? "";
    if (names.includes(",")) return Promise.reject(new Error("no plugin named spotify"));
    if (names === "discogs")
      return Promise.resolve({
        stdout: `beets version 2.15.0\nplugins: discogs, musicbrainz\n`,
        stderr: "",
      });
    return Promise.reject(new Error(`no plugin named ${names}`));
  };
  const found = await probeInstalledPlugins(
    location,
    settings({ mode: "container" }),
    ["discogs", "spotify"],
    { exec },
  );
  assert.deepEqual(found, ["discogs"]);
  assert.deepEqual(seen[0], ["exec", "plex", "beet", "-p", "discogs,spotify", "version"]);
  assert.equal(seen.length, 3);

  const discovered = await discoverBeets(
    settings({
      mode: "executable",
      beetPath: executable(makeTempDir("fork-b-"), "beet"),
      probeInstalledPlugins: true,
    }),
    {
      exec: (_file, args) =>
        args.includes("-p")
          ? Promise.resolve({ stdout: "beets version 2.15.0\nplugins: discogs\n", stderr: "" })
          : Promise.resolve({ stdout: VERSION_OUT, stderr: "" }),
      env: { PATH: "" },
      listDir: () => [],
    },
  );
  assert.ok(discovered.installed?.notEnabled.includes("discogs"));
  assert.deepEqual(discovered.installed?.via, ["pluginProbe"]);
});

test("read-only runner refuses writing commands before anything starts", async () => {
  const location = { path: "/bin/beet", foundVia: "setting" as const };
  const exec: ExecFn = () => Promise.reject(new Error("must not run"));
  for (const args of [
    ["import", "/x"],
    ["modify", "a=b"],
    ["ls", "-o", "f"],
    ["update"],
    ["-p", "x", "move"],
  ]) {
    await assert.rejects(
      runReadOnlyBeet(location, args, { settings: DEFAULT_BEETS_CONNECTOR_SETTINGS, exec }),
      /Refusing/,
    );
  }
});

test("jobs allowlist: exact argv, dry runs use --pretend, queries can't smuggle options", () => {
  assert.ok(BEETS_JOB_KINDS.includes("fetchart"));
  assert.deepEqual(buildBeetArgs("/o.yaml", { kind: "import", dryRun: true, paths: ["/mnt/in"] }), [
    "-c",
    "/o.yaml",
    "import",
    "--pretend",
    "/mnt/in",
  ]);
  assert.deepEqual(
    buildBeetArgs("/o.yaml", { kind: "import", dryRun: false, paths: ["/mnt/in"] }),
    ["-c", "/o.yaml", "import", "--quiet", "/mnt/in"],
  );
  assert.deepEqual(
    previewArgs("/o.yaml", { kind: "fetchart", dryRun: true, query: ["artist:X"] }, "F"),
    {
      readOnly: true,
      args: ["-c", "/o.yaml", "ls", "-a", "-f", "F", "artist:X", "artpath::^$"],
    },
  );
  assert.throws(
    () => buildBeetArgs("/o.yaml", { kind: "fetchart", dryRun: false, query: ["--force"] }),
    BeetsJobError,
  );
  assert.throws(
    () => buildBeetArgs("/o.yaml", { kind: "import", dryRun: false, paths: [] }),
    BeetsJobError,
  );
  assert.throws(() => buildBeetArgs("/o.yaml", { kind: "fetchart", dryRun: true }), BeetsJobError);
  assert.throws(
    () => assertJobArgs({ kind: "fetchart", dryRun: false }, ["-c", "/o.yaml", "fetchart", "-f"]),
    BeetsJobError,
  );
  assert.doesNotThrow(() =>
    assertJobArgs({ kind: "fetchart", dryRun: false }, ["-c", "/o.yaml", "fetchart"]),
  );
});

test("overlay file is 0600 YAML with quoted strings; runBeetsJob logs to a 0600 file and masks secrets", async () => {
  const dir = makeTempDir("fork-overlay-");
  const file = writeOverlayFile(join(dir, "overlays"), {
    plugins: ["fetchart"],
    fetchart: { sources: ["coverart", "itunes"], minwidth: 500 },
    discogs: { user_token: "abc: def" },
  });
  assert.equal(statSync(file.path).mode & 0o777, 0o600);
  assert.match(file.text, /plugins:\n {2}- "fetchart"/);
  assert.match(file.text, /user_token: "abc: def"/);
  assert.ok(toYaml({ a: true, b: null, c: 2 }).endsWith("\na: yes\nb: null\nc: 2\n"));

  const calls: { file: string; args: readonly string[] }[] = [];
  const spawnFn: SpawnFn = (program, args, options) => {
    calls.push({ file: program, args });
    options.onOutput("fetching art\napi_key: SECRET123\n");
    return Promise.resolve({ exitCode: 0, signal: null });
  };
  const logPath = join(dir, "logs", "run-1.log");
  mkdirSync(join(dir, "logs"), { recursive: true });
  const result = await runBeetsJob(
    { path: "/usr/bin/podman", foundVia: "container", prefixArgs: ["exec", "plex", "beet"] },
    { kind: "fetchart", dryRun: false, query: ["album:Foo"] },
    {
      settings: settings({ mode: "container" }),
      overlayPath: file.path,
      overlayPathForBeets: "/beets/config/o.yaml",
      logPath,
      spawnFn,
    },
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(calls[0]?.args, [
    "exec",
    "plex",
    "beet",
    "-c",
    "/beets/config/o.yaml",
    "fetchart",
    "album:Foo",
  ]);
  assert.equal(statSync(logPath).mode & 0o777, 0o600);
  const log = readFileSync(logPath, "utf8");
  assert.ok(!log.includes("SECRET123"));
  assert.match(log, /\[exit 0\]/);

  const failed = await runBeetsJob(
    { path: "/bin/beet", foundVia: "setting" },
    { kind: "lyrics", dryRun: false },
    {
      settings: DEFAULT_BEETS_CONNECTOR_SETTINGS,
      overlayPath: file.path,
      logPath: join(dir, "logs", "run-2.log"),
      spawnFn: () => Promise.resolve({ exitCode: 1, signal: null }),
    },
  );
  assert.equal(failed.status, "failed");
  await assert.rejects(
    runBeetsJob(
      { path: "/bin/beet", foundVia: "setting" },
      { kind: "lyrics", dryRun: false, query: ["-x"] },
      {
        settings: DEFAULT_BEETS_CONNECTOR_SETTINGS,
        overlayPath: file.path,
        logPath: join(dir, "logs", "run-3.log"),
        spawnFn,
      },
    ),
    BeetsJobError,
  );
  assert.equal(calls.length, 1);
});
