// App access requests: the public ask/poll pair the Android app uses before it
// can join the tailnet, the admin approval that mints the key, and the tailnet
// configuration. Mounted from routes/metadataProviders.ts (one wiring point).

import { Hono, type Context } from "hono";
import * as v from "valibot";
import { dbOps } from "../../db/helpers/index.ts";
import { requireAdmin, requireAuth } from "../../middleware/guards.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { aurralDb } from "../libraryGlue.ts";
import {
  AccessRequestError,
  approveAccessRequest,
  createAccessRequest,
  denyAccessRequest,
  listAccessRequests,
  pollAccessRequest,
  readTailnetConfig,
  writeTailnetConfig,
} from "../tailnet/accessRequests.ts";

const requestInput = v.object({
  email: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
  note: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(300))),
  deviceName: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(100))),
});

const tailnetPatch = v.object({
  oauthClientId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
  oauthClientSecret: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(400))),
  tailnet: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
  serverAddress: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
  tag: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(100))),
  autoApproveAccounts: v.optional(v.boolean()),
});

const tokenParam = v.object({ token: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)) });

function failure<E extends AppEnv>(c: Context<E>, error: unknown) {
  if (error instanceof AccessRequestError) return c.json({ error: error.message }, error.status);
  return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
}

const configView = () => {
  const config = readTailnetConfig();
  return { ...config, oauthClientSecret: config.oauthClientSecret ? "set" : "" };
};

export default new Hono<AppEnv>()
  // Public: ask for access (the app already knows the address of this server).
  .post("/access-requests", validate("json", requestInput), (c) => {
    const db = aurralDb();
    const input = c.req.valid("json");
    const created = createAccessRequest(db, input);
    const admins = db
      .prepare<[], { id: number }>("SELECT id FROM users WHERE role = 'admin' AND status = 'active'")
      .all();
    for (const admin of admins) {
      dbOps.upsertInboxItem({
        userId: admin.id,
        kind: "accessRequest",
        sourceKey: String(created.id),
        title: input.deviceName ? `${input.deviceName} wants app access` : "App access request",
        subtitle: input.note || input.email || "Approve to mint a tailnet key",
        href: "/settings/users",
        metadata: { requestId: created.id },
      });
    }
    return c.json(created, 202);
  })
  // Public: poll by the one-time token; the key is handed out exactly once.
  .get("/access-requests/:token", validate("param", tokenParam), (c) =>
    c.json(pollAccessRequest(aurralDb(), c.req.valid("param").token), 200),
  )
  // Admin: review and decide.
  .get("/access-requests", requireAuth, requireAdmin, (c) =>
    c.json({ requests: listAccessRequests(aurralDb()) }, 200),
  )
  .post("/access-requests/:id/approve", requireAuth, requireAdmin, async (c) => {
    try {
      const result = await approveAccessRequest(
        aurralDb(),
        Number(c.req.param("id")),
        c.var.user.id,
      );
      return c.json(result, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  .post("/access-requests/:id/deny", requireAuth, requireAdmin, (c) => {
    try {
      return c.json(denyAccessRequest(aurralDb(), Number(c.req.param("id")), c.var.user.id), 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  // Admin: Tailscale OAuth client + the address handed to the app.
  .get("/tailnet-access", requireAuth, requireAdmin, (c) => c.json({ config: configView() }, 200))
  .put(
    "/tailnet-access",
    requireAuth,
    requireAdmin,
    validate("json", tailnetPatch),
    (c) => {
      writeTailnetConfig(c.req.valid("json"));
      return c.json({ config: configView() }, 200);
    },
  );
