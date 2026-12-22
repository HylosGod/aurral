// OTA publishing for the Android shell. The APK and its metadata live in the
// server's data directory; admins publish, signed-in apps read and download.
// The WebView handles most updates by itself - this is only for the native
// shell, which Android must install with its own package installer.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import * as v from "valibot";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { requireAdmin, requireAuth } from "../../middleware/guards.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";

const UPDATE_DIR = path.join(resolveAurralDataDir(), "android");
const APK_PATH = path.join(UPDATE_DIR, "aurral-latest.apk");
const META_PATH = path.join(UPDATE_DIR, "aurral-latest.json");
const MAX_APK_BYTES = 300 * 1024 * 1024;

const updateSchema = v.object({
  versionCode: v.pipe(v.number(), v.integer(), v.minValue(1)),
  versionName: v.pipe(v.string(), v.maxLength(80)),
  notes: v.pipe(v.string(), v.maxLength(4000)),
  sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
  publishedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
type AndroidUpdate = v.InferOutput<typeof updateSchema>;

const readUpdate = (): AndroidUpdate | null => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(META_PATH, "utf8"));
    return v.is(updateSchema, parsed) ? parsed : null;
  } catch {
    return null;
  }
};

async function publish(bytes: Buffer, fields: { versionCode: number; versionName: string; notes: string }) {
  await fsp.mkdir(UPDATE_DIR, { recursive: true });
  const update: AndroidUpdate = {
    ...fields,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    publishedAt: Date.now(),
  };
  await fsp.writeFile(`${APK_PATH}.tmp`, bytes);
  await fsp.rename(`${APK_PATH}.tmp`, APK_PATH);
  await fsp.writeFile(`${META_PATH}.tmp`, JSON.stringify(update));
  await fsp.rename(`${META_PATH}.tmp`, META_PATH);
  return update;
}

export default new Hono<AppEnv>()
  .basePath("/android")
  .get("/update", requireAuth, (c) => c.json({ update: readUpdate() }, 200))
  .get("/update/apk", requireAuth, async (c) => {
    const update = readUpdate();
    if (!update || !fs.existsSync(APK_PATH)) return c.json({ error: "No update published" }, 404);
    c.header("Content-Type", "application/vnd.android.package-archive");
    c.header("Content-Disposition", `attachment; filename="aurral-${update.versionName}.apk"`);
    c.header("Content-Length", String(update.size));
    return c.body(await fsp.readFile(APK_PATH), 200);
  })
  .put("/update", requireAdmin, async (c) => {
    const body = await c.req.parseBody();
    const apk = body.apk;
    if (!(apk instanceof File)) return c.json({ error: "apk file is required" }, 400);
    const versionCode = Number(body.versionCode);
    const versionName = String(body.versionName ?? "").trim();
    if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
      return c.json({ error: "versionCode must be a positive integer" }, 400);
    }
    if (!versionName || versionName.length > 80) {
      return c.json({ error: "versionName is required" }, 400);
    }
    if (apk.size <= 0 || apk.size > MAX_APK_BYTES) {
      return c.json({ error: "apk is empty or too large" }, 400);
    }
    const bytes = Buffer.from(await apk.arrayBuffer());
    const update = await publish(bytes, {
      versionCode,
      versionName,
      notes: String(body.notes ?? "").slice(0, 4000),
    });
    return c.json({ update }, 200);
  })
  .delete("/update", requireAdmin, async (c) => {
    await fsp.rm(APK_PATH, { force: true });
    await fsp.rm(META_PATH, { force: true });
    return c.json({ update: null }, 200);
  });
