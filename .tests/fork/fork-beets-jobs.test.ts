// Beets jobs service: overlay + preview + approval of that exact preview + run
// log, with faked Beets processes and a temp data dir.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "vite-plus/test";
import type { BeetsDiscovery, ExecFn, SpawnFn } from "../../backend/fork/beets/index.ts";
import {
  approveBeetsJob,
  beetsRunLog,
  BeetsJobStateError,
  discardBeetsJob,
  previewBeetsJob,
  recentBeetsJobs,
} from "../../backend/fork/beetsJobs/service.ts";
import { writeForkSetting } from "../../backend/fork/db/forkSettings.ts";
import { createProviderRegistry } from "../../backend/fork/metadata/index.ts";
import {
  DEFAULT_BEETS_SOURCE_SETTINGS,
  updateBeetsSource,
} from "../../backend/fork/outsideIndex/store.ts";
import { makeTempDir } from "./beetsFixture.ts";
import { fixtureForkDb } from "./libraryFixture.ts";

const discovery = (location: BeetsDiscovery["location"]): BeetsDiscovery => ({
  mode: "auto",
  location,
  probe: {
    version: "2.15.0",
    plugins: ["fetchart", "lyrics", "musicbrainz"],
    pythonVersion: "3.12",
    warnings: [],
  },
  configuredPlugins: ["fetchart", "lyrics", "musicbrainz"],
  disabledPlugins: [],
  installed: {
    installed: ["discogs", "fetchart", "lyrics", "musicbrainz"],
    notEnabled: ["discogs"],
    via: ["pluginProbe"],
    warnings: [],
  },
  libraryDbPath: null,
  musicDirectory: null,
  beetsLibraryDbPath: null,
  beetsMusicDirectory: null,
  checkedAt: 0,
  error: null,
});

const LOCATION = { path: "/usr/bin/beet", foundVia: "setting" as const };

function deps(lsOutput: { value: string }, spawned: string[][]) {
  const exec: ExecFn = (_file, args) => {
    assert.ok(args.includes("ls"), `only read-only ls may run here, got ${args.join(" ")}`);
    return Promise.resolve({ stdout: lsOutput.value, stderr: "" });
  };
  const spawnFn: SpawnFn = (_file, args, options) => {
    spawned.push([...args]);
    options.onOutput(
      args.includes("--pretend") ? "Would import: /in/Album\n" : "fetchart: got cover\n",
    );
    return Promise.resolve({ exitCode: 0, signal: null });
  };
  return {
    discovery: discovery(LOCATION),
    registry: createProviderRegistry(() => null),
    dataDir: makeTempDir("fork-data-"),
    exec,
    spawnFn,
  };
}

test("query job: read-only ls preview, approve exactly it, run log; overlay is 0600 and leaves user config alone", async () => {
  const fork = fixtureForkDb();
  const ls = { value: "1\u001fA - LP\u001fOne\n2\u001fB - EP\u001fTwo\n" };
  const spawned: string[][] = [];
  const d = deps(ls, spawned);
  const preview = await previewBeetsJob(fork, { kind: "fetchart", query: ["artist:A"] }, d);
  assert.equal(preview.preview.kind, "query");
  assert.equal(preview.preview.count, 2);
  assert.deepEqual(preview.preview.sample, ["A - LP — One", "B - EP — Two"]);
  assert.equal(spawned.length, 0, "preview never runs a writing job");
  const overlayFile =
    fork.prepare<[], { overlay_path: string }>("SELECT overlay_path FROM fork_beets_jobs").get()
      ?.overlay_path ?? "";
  assert.equal(statSync(overlayFile).mode & 0o777, 0o600);
  assert.ok(overlayFile.startsWith(d.dataDir));

  await assert.rejects(
    approveBeetsJob(fork, { jobId: preview.jobId, hash: "f".repeat(64) }, d),
    BeetsJobStateError,
  );
  const started = await approveBeetsJob(fork, { jobId: preview.jobId, hash: preview.hash }, d);
  const result = await started.done;
  assert.equal(result.status, "ok");
  assert.deepEqual(spawned[0]?.slice(2), ["fetchart", "artist:A"]);
  assert.equal(spawned[0]?.[0], "-c");
  assert.match(beetsRunLog(fork, started.runId).join("\n"), /got cover/);
  assert.equal(statSync(started.logPath).mode & 0o777, 0o600);
  const [recent] = recentBeetsJobs(fork);
  assert.equal(recent?.status, "done");
  assert.equal(recent?.runStatus, "ok");
  await assert.rejects(
    approveBeetsJob(fork, { jobId: preview.jobId, hash: preview.hash }, d),
    /already done/,
  );
});

test("approval is refused when the touched items or the step settings changed", async () => {
  const fork = fixtureForkDb();
  const ls = { value: "1\u001fA - LP\u001fOne\n" };
  const spawned: string[][] = [];
  const d = deps(ls, spawned);
  const first = await previewBeetsJob(fork, { kind: "lyrics" }, d);
  ls.value += "2\u001fB - EP\u001fTwo\n";
  await assert.rejects(
    approveBeetsJob(fork, { jobId: first.jobId, hash: first.hash }, d),
    /changed since the preview/,
  );
  const second = await previewBeetsJob(fork, { kind: "lyrics" }, d);
  writeForkSetting(fork, "beetsJobs", {
    enabledSteps: ["lyrics"],
    stepOptions: { lyrics: { synced: "yes" } },
  });
  await assert.rejects(
    approveBeetsJob(fork, { jobId: second.jobId, hash: second.hash }, d),
    /settings changed/,
  );
  const third = await previewBeetsJob(fork, { kind: "lyrics" }, d);
  discardBeetsJob(fork, third.jobId);
  await assert.rejects(
    approveBeetsJob(fork, { jobId: third.jobId, hash: third.hash }, d),
    /discarded/,
  );
  assert.equal(spawned.length, 0);
});

test("pretend jobs preview with a dry run; jobs need their plugin and a runnable Beets", async () => {
  const fork = fixtureForkDb();
  const spawned: string[][] = [];
  const d = deps({ value: "" }, spawned);
  const preview = await previewBeetsJob(fork, { kind: "import", paths: ["/in/Album"] }, d);
  assert.equal(preview.preview.kind, "pretend");
  assert.ok(spawned[0]?.includes("--pretend"));
  assert.ok(preview.preview.sample.some((line) => /Would import/.test(line)));
  await assert.rejects(
    previewBeetsJob(fork, { kind: "replaygain" }, d),
    /needs the replaygain plugin/,
  );
  await assert.rejects(
    previewBeetsJob(fork, { kind: "fetchart" }, { ...d, discovery: discovery(null) }),
    /No runnable Beets/,
  );
  await assert.rejects(previewBeetsJob(fork, { kind: "rm" }, d), /Unknown Beets job/);
});

test("full clean-up previews each available step and runs them in order", async () => {
  const fork = fixtureForkDb();
  const spawned: string[][] = [];
  const d = deps({ value: "1\u001fA - LP\u001fOne\n" }, spawned);
  const preview = await previewBeetsJob(
    fork,
    { kind: "maintenance", query: ["artist:A"], includeMove: true },
    d,
  );
  assert.equal(preview.preview.kind, "sequence");
  assert.deepEqual(
    preview.preview.steps.map((step) => step.kind),
    ["retag", "fetchart", "lyrics", "move"],
  );
  assert.ok(preview.preview.skipped.includes("replaygain"));
  // A query step previews with `beet ls`; only --pretend steps may spawn here.
  assert.ok(spawned.every((args) => args.includes("--pretend")));

  const before = spawned.length;
  const started = await approveBeetsJob(fork, { jobId: preview.jobId, hash: preview.hash }, d);
  const result = await started.done;
  assert.equal(result.status, "ok");
  const ran = spawned
    .slice(before)
    .filter((args) => !args.includes("--pretend"))
    .map((args) => args[2]);
  assert.deepEqual(ran, ["import", "fetchart", "lyrics", "move"]);
  const retagArgs = spawned.find((args) => args[2] === "import") ?? [];
  for (const flag of ["-L", "-I", "-q", "--quiet-fallback=skip", "-C", "-M", "-w"]) {
    assert.ok(retagArgs.includes(flag), `retag args include ${flag}`);
  }
  assert.match(result.tail.join("\n"), /steps: retag=ok, fetchart=ok, lyrics=ok, move=ok/);
  const retagPreview = preview.preview.steps.find((step) => step.kind === "retag");
  assert.equal(retagPreview?.mode, "query");
  assert.equal(retagPreview?.count, 1);
});

test("container mode passes the overlay as a container path, and needs a mapping for it", async () => {  const fork = fixtureForkDb();
  const spawned: string[][] = [];
  const d = deps({ value: "1\u001fA\u001fT\n" }, spawned);
  const container = {
    ...d,
    discovery: discovery({
      path: "/usr/bin/podman",
      foundVia: "container",
      prefixArgs: ["exec", "plex", "beet"],
      container: "plex",
    }),
  };
  updateBeetsSource(fork, {
    settings: {
      ...DEFAULT_BEETS_SOURCE_SETTINGS,
      connector: {
        ...DEFAULT_BEETS_SOURCE_SETTINGS.connector,
        mode: "container",
        containerName: "plex",
      },
    },
  });
  await assert.rejects(
    previewBeetsJob(fork, { kind: "fetchart" }, container),
    /container path mapping/,
  );
  updateBeetsSource(fork, {
    settings: {
      ...DEFAULT_BEETS_SOURCE_SETTINGS,
      connector: {
        ...DEFAULT_BEETS_SOURCE_SETTINGS.connector,
        mode: "container",
        containerName: "plex",
        containerPathMappings: [{ from: "/aurral-data", to: d.dataDir }],
      },
    },
  });
  const preview = await previewBeetsJob(fork, { kind: "fetchart" }, container);
  const started = await approveBeetsJob(
    fork,
    { jobId: preview.jobId, hash: preview.hash },
    container,
  );
  await started.done;
  assert.deepEqual(spawned[0]?.slice(0, 3), ["exec", "plex", "beet"]);
  assert.match(
    spawned[0]?.[4] ?? "",
    /^\/aurral-data\/beets\/overlays\/overlay-[0-9a-f]{16}\.yaml$/,
  );
  assert.match(readFileSync(started.logPath, "utf8"), /\$ beet -c \/aurral-data/);
});
