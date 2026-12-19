// Fork tools API through Aurral's real router, on an isolated data dir and an
// isolated fork.db: admin-only guards, fork settings, provider order, and the
// preview -> approve -> revert shape of ID correction, path fix and clean
// versions (on an empty library).
import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { api }, { closeForkDb }] = await setupIsolatedBackend(
  "fork-routes",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/fork/db/forkDb.ts"),
);

afterAll(async () => {
  closeForkDb();
  db.close();
  await cleanupIsolatedState(isolatedState);
});

const admin = signedInAs(testUser(1, { role: "admin" })).route("/", api);
const member = signedInAs(testUser(2)).route("/", api);

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function call(app: typeof admin, path: string, init?: RequestInit) {
  const response = await app.request(path, init);
  const body: Record<string, unknown> = await response.json();
  return { status: response.status, body };
}

test("fork tools are admin-only", async () => {
  for (const path of [
    "/fork/settings",
    "/fork/beets/jobs",
    "/fork/id-correction",
    "/fork/path-fix",
    "/fork/clean-versions",
  ]) {
    assert.equal((await member.request(path)).status, 403, path);
  }
});

test("fork settings round-trip and unknown keys are rejected", async () => {
  const saved = await call(
    admin,
    "/fork/settings/versionType",
    json("PUT", { global: "both", byArtist: { "Crime Affiliates": "cleanOnly" }, byGenre: {} }),
  );
  assert.equal(saved.status, 200);
  const read = await call(admin, "/fork/settings");
  assert.deepEqual(read.body.versionType, {
    global: "both",
    byArtist: { "crime affiliates": "cleanOnly" },
    byGenre: {},
  });
  assert.equal((await admin.request("/fork/settings/secrets", json("PUT", {}))).status, 400);
});

test("provider order rewrites priorities and refuses unknown providers", async () => {
  const listed = await call(admin, "/fork/metadata-providers");
  assert.equal(listed.status, 200);
  const providers = Array.isArray(listed.body.providers) ? listed.body.providers : [];
  const ids = providers.flatMap((entry) =>
    typeof entry === "object" && entry && "id" in entry && typeof entry.id === "string"
      ? [entry.id]
      : [],
  );
  assert.ok(ids.includes("musicbrainz"));
  const reversed = [...ids].reverse();
  assert.equal(
    (await admin.request("/fork/metadata-providers-order", json("PUT", { order: reversed })))
      .status,
    200,
  );
  const again = await call(admin, "/fork/metadata-providers");
  const first = Array.isArray(again.body.providers) ? again.body.providers[0] : null;
  assert.equal(typeof first === "object" && first && "id" in first ? first.id : null, reversed[0]);
  assert.equal(
    (await admin.request("/fork/metadata-providers-order", json("PUT", { order: ["nope"] })))
      .status,
    400,
  );
});

test("change tools: preview shape, approval must match, unknown runs 4xx", async () => {
  const idPreview = await call(admin, "/fork/id-correction/preview", json("POST", {}));
  assert.equal(idPreview.status, 200);
  const run = idPreview.body.preview;
  assert.ok(typeof run === "object" && run && "runId" in run && "hash" in run);
  const wrongHash = await admin.request(
    "/fork/id-correction/apply",
    json("POST", { runId: run.runId, hash: "0".repeat(64) }),
  );
  assert.ok(wrongHash.status >= 400 && wrongHash.status < 500);

  const pathPreview = await call(
    admin,
    "/fork/path-fix/preview",
    json("POST", { from: "/run/media/user/Music", to: "/mnt/music" }),
  );
  assert.equal(pathPreview.status, 200);
  const clean = await call(admin, "/fork/clean-versions/preview", json("POST", { action: "flag" }));
  assert.equal(clean.status, 200);
  assert.ok(
    (await admin.request("/fork/clean-versions/999/revert", json("POST", {}))).status >= 400,
  );
  const history = await call(admin, "/fork/clean-versions");
  assert.equal(history.status, 200);
});

test("space gate API: status for users, numbers only for admins, no way to disable", async () => {
  const status = await call(member, "/fork/space-gate");
  assert.equal(status.status, 200);
  const gate = status.body.spaceGate as Record<string, unknown>;
  assert.equal(typeof gate.message, "string");
  assert.equal(typeof gate.blocked, "boolean");

  const payload = {
    enabled: false,
    disabled: true,
    maxSizeGb: 0,
    freeFloorGb: -4,
    freeFloorPercent: 0,
  };
  assert.equal(
    (await member.request("/fork/settings/spaceGate", json("PUT", payload))).status,
    403,
  );
  const saved = await call(admin, "/fork/settings/spaceGate", json("PUT", payload));
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.spaceGate, {
    tempFolder: "",
    maxSizeGb: 1,
    freeFloorGb: 1,
    freeFloorPercent: 1,
  });
  assert.equal((await admin.request("/fork/space-gate/disable", json("POST", {}))).status, 404);
});
