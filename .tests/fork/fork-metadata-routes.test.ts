import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, test } from "vite-plus/test";
import { testUser } from "../helpers/userFixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { makeTempDir, writeBeetsLibrary } from "./beetsFixture.ts";

const tempDir = makeTempDir("fork-routes-");
process.env.AURRAL_FORK_DB_PATH = join(tempDir, "fork.db");

const [isolatedState, { default: forkRoutes }, { closeForkDb }] = await setupIsolatedBackend(
  "fork-metadata-routes",
  () => import("../../backend/fork/routes/metadataProviders.ts"),
  () => import("../../backend/fork/db/forkDb.ts"),
);

afterAll(async () => {
  closeForkDb();
  await cleanupIsolatedState(isolatedState);
});

const admin = signedInAs(testUser(1, { role: "admin" })).route("/", forkRoutes);
const json = (method: string, body: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("non-admins can't read or change metadata providers", async () => {
  const user = signedInAs(testUser(2, { role: "user" })).route("/", forkRoutes);
  assert.equal((await user.request("/fork/metadata-providers")).status, 403);
  assert.equal(
    (await signedInAs(undefined).route("/", forkRoutes).request("/fork/metadata-providers")).status,
    401,
  );
});

test("lists the core providers with defaults and never returns secrets", async () => {
  const listed = await admin.request("/fork/metadata-providers");
  assert.equal(listed.status, 200);
  const body = await listed.json();
  const ids = body.providers.map((provider: { id: string }) => provider.id);
  for (const id of [
    "musicbrainz",
    "acoustid",
    "deezer",
    "spotify",
    "discogs",
    "coverart",
    "lyrics",
    "lastfm",
  ]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(typeof body.beets.found, "boolean");

  const saved = await admin.request(
    "/fork/metadata-providers/discogs",
    json("PUT", { enabled: true, credentials: { token: "never-echo-this" } }),
  );
  const text = await saved.text();
  assert.equal(saved.status, 200, text);
  assert.ok(!text.includes("never-echo-this"));
  assert.deepEqual(JSON.parse(text).provider.credentialsSet, ["token"]);

  const unknown = await admin.request(
    "/fork/metadata-providers/discogs",
    json("PUT", { credentials: { nope: "x" } }),
  );
  assert.equal(unknown.status, 400);
  assert.equal(
    (
      await admin.request(
        "/fork/metadata-providers/beets%3Anothing",
        json("PUT", { enabled: true }),
      )
    ).status,
    404,
  );
});

test("Beets outside index: settings, preview and apply over HTTP", async () => {
  const libraryDbPath = join(tempDir, "library.db");
  writeBeetsLibrary(libraryDbPath, [
    { id: 1, path: "/m/a.flac", title: "A", artist: "A", album: "A", mb_trackid: "rec-a" },
  ]);
  const settings = {
    connector: { beetPath: "", venvPath: "", userConfigPath: "", readEffectiveConfig: false },
    libraryDbPath,
    pathMappings: [],
    schedule: { kind: "nightlyWindow", startHour: 3, endHour: 5 },
    autoApply: false,
  };
  const put = await admin.request(
    "/fork/outside-index/beets",
    json("PUT", { enabled: true, settings }),
  );
  assert.equal(put.status, 200, await put.clone().text());
  const preview = await admin.request("/fork/outside-index/beets/preview", { method: "POST" });
  const previewBody = await preview.json();
  assert.equal(preview.status, 200, JSON.stringify(previewBody));
  assert.equal(previewBody.preview.summary.adds, 1);
  const stale = await admin.request(
    "/fork/outside-index/beets/apply",
    json("POST", { hash: "0".repeat(64) }),
  );
  assert.equal(stale.status, 409);
  const apply = await admin.request(
    "/fork/outside-index/beets/apply",
    json("POST", { hash: previewBody.preview.hash }),
  );
  assert.equal(apply.status, 200);
  const source = await (await admin.request("/fork/outside-index/beets")).json();
  assert.equal(source.enabled, true);
  assert.ok(source.runs.length >= 3);
});
