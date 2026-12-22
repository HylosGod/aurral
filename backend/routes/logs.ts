import { create as contentDisposition } from "content-disposition";
import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../middleware/guards.ts";
import { rateLimit } from "../middleware/rateLimit.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { LOG_LEVELS, recordLog } from "../services/logger.ts";
import {
  exportLogs,
  getFreshSince,
  isDebugLoggingOn,
  listLogProblems,
  queryLogs,
  setDebugLogging,
  setFreshSince,
} from "../services/logs.ts";

const HOUR_MS = 60 * 60 * 1000;
const text = v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)));
const whole = (max: number) =>
  v.pipe(
    v.string(),
    v.regex(/^\d+$/),
    v.transform(Number),
    v.check((value) => Number.isSafeInteger(value) && value <= max),
  );
const positive = (max: number) =>
  v.pipe(
    whole(max),
    v.check((value) => value > 0),
  );
const hours = v.optional(positive(24 * 30), "24");
const level = v.optional(v.picklist(LOG_LEVELS));

const listQuery = v.object({
  level,
  cat: text,
  q: text,
  fp: text,
  req: text,
  job: text,
  before: v.optional(whole(Number.MAX_SAFE_INTEGER)),
  after: v.optional(whole(Number.MAX_SAFE_INTEGER)),
  hours: v.optional(positive(24 * 30)),
  limit: v.optional(positive(1000), "200"),
});

const capped = (max: number) => v.pipe(v.string(), v.maxLength(max));
const clientEvent = v.object({
  kind: v.optional(
    v.picklist([
      "error",
      "rejection",
      "react",
      "console",
      "network",
      "websocket",
      "playback",
      "lifecycle",
      "native",
    ]),
  ),
  source: v.optional(v.picklist(["error", "rejection", "react"])),
  level: v.optional(v.picklist(LOG_LEVELS)),
  at: v.optional(v.number()),
  sessionId: v.optional(capped(100)),
  deviceId: v.optional(capped(100)),
  platform: v.optional(v.picklist(["web", "android", "ios", "desktop", "unknown"])),
  appVersion: v.optional(capped(80)),
  page: v.optional(capped(500)),
  requestId: v.optional(capped(100)),
  name: v.optional(capped(200)),
  message: v.pipe(v.string(), v.maxLength(2000)),
  stack: v.optional(capped(8000)),
  details: v.optional(v.record(v.string(), v.unknown())),
});
const clientBatch = v.object({
  events: v.pipe(v.array(clientEvent), v.minLength(1), v.maxLength(50)),
});
const clientReport = v.union([clientEvent, clientBatch]);

const isoAt = (at: number | undefined) => {
  if (!at) return undefined;
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

type ClientEvent = v.InferOutput<typeof clientEvent>;

const clientKind = (event: ClientEvent) => event.kind ?? event.source ?? "error";
const clientLevel = (event: ClientEvent): "debug" | "info" | "warn" | "error" =>
  event.level ?? (clientKind(event) === "console" ? "info" : "error");
const clientError = (event: ClientEvent) =>
  event.stack
    ? Object.assign(new Error(event.message), {
        name: event.name || "Error",
        stack: event.stack,
      })
    : undefined;
const clientData = (event: ClientEvent, username: string) => {
  const at = isoAt(event.at);
  return {
    ...(event.details ?? {}),
    kind: clientKind(event),
    ...(event.page && { page: event.page }),
    ...(event.sessionId && { sessionId: event.sessionId }),
    ...(event.deviceId && { deviceId: event.deviceId }),
    ...(event.platform && { platform: event.platform }),
    ...(event.appVersion && { appVersion: event.appVersion }),
    ...(event.requestId && { requestId: event.requestId }),
    ...(at && { at }),
    user: username,
  };
};

const since = (value: number) => Date.now() - value * HOUR_MS;
const freshSince = (start = 0) => {
  const value = getFreshSince();
  return value === null || value <= start ? null : new Date(value).toISOString();
};

export default new Hono<AppEnv>()
  .basePath("/logs")
  .use(requireAuth)
  .post(
    "/client",
    rateLimit({ windowMs: 60_000, limit: 60 }),
    validate("json", clientReport),
    (c) => {
      const report = c.req.valid("json");
      const events = "events" in report ? report.events : [report];
      for (const event of events) {
        recordLog(
          clientLevel(event),
          "client",
          event.message || "Client event",
          clientData(event, c.var.user.username),
          { error: clientError(event) },
        );
      }
      return c.body(null, 204);
    },
  )
  .use(requireAdmin)
  .get("/", noCache, validate("query", listQuery), async (c) => {
    const { hours: window, ...query } = c.req.valid("query");
    const entries = await queryLogs({
      ...query,
      ...(window && { since: since(window) }),
    });
    return c.json({ entries, debug: isDebugLoggingOn() }, 200);
  })
  .get("/problems", noCache, validate("query", v.object({ hours })), async (c) => {
    const start = since(c.req.valid("query").hours);
    return c.json(
      {
        problems: await listLogProblems(start),
        since: new Date(start).toISOString(),
        freshSince: freshSince(start),
        debug: isDebugLoggingOn(),
      },
      200,
    );
  })
  .get(
    "/export",
    noCache,
    validate("query", v.object({ hours, level: v.optional(v.picklist(LOG_LEVELS), "info") })),
    async (c) => {
      const query = c.req.valid("query");
      const body = await exportLogs({ since: since(query.hours), level: query.level });
      c.header("Content-Type", "text/plain; charset=utf-8");
      c.header(
        "Content-Disposition",
        contentDisposition(`aurral-logs-${new Date().toISOString().slice(0, 10)}.txt`),
      );
      return c.body(body, 200);
    },
  )
  .post("/fresh", (c) => {
    setFreshSince(Date.now());
    return c.json({ freshSince: freshSince() }, 200);
  })
  .delete("/fresh", (c) => {
    setFreshSince(null);
    return c.json({ freshSince: freshSince() }, 200);
  })
  .put("/debug", validate("json", v.object({ enabled: v.boolean() })), (c) => {
    setDebugLogging(c.req.valid("json").enabled);
    return c.json({ debug: isDebugLoggingOn() }, 200);
  });
