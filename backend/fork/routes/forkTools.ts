// Fork tools API (admin only), mounted inside routes/metadataProviders.ts so
// upstream keeps a single wiring point: fork settings (version type,
// clean-version, Beets steps), provider priority order, Beets jobs, ID
// correction, the /run/media path fix and clean-version stripping. Every
// change follows preview -> approve (run id + hash) -> apply -> revert.

import { Hono, type Context } from "hono";
import * as v from "valibot";
import { logger } from "../../services/logger.ts";
import { requireAdmin, requireAuth } from "../../middleware/guards.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { BEETS_JOBS, BEETS_JOB_KINDS } from "../beets/index.ts";
import {
  approveBeetsJob,
  beetsRunLog,
  BeetsJobStateError,
  buildJobOverlay,
  discardBeetsJob,
  previewBeetsJob,
  recentBeetsJobs,
} from "../beetsJobs/service.ts";
import { ChangeRunError, listChangeRuns } from "../changes/runStore.ts";
import { StaleRowError } from "../changes/rowOps.ts";
import {
  applyPathFix,
  parsePathFixOptions,
  previewPathFix,
  revertPathFix,
} from "../changes/pathFix.ts";
import { getForkDb } from "../db/forkDb.ts";
import { readForkSetting, writeForkSetting } from "../db/forkSettings.ts";
import { resolveArtistCatalog } from "../metadata/fallback.ts";
import { providerSettingsStore } from "../db/providerSettings.ts";
import { aurralDb, forkDataDir, libraryRoot, refreshLibraryViews } from "../libraryGlue.ts";
import {
  applyIdCorrection,
  parseIdCorrectionOptions,
  previewIdCorrection,
  revertIdCorrection,
} from "../outsideIndex/idCorrection.ts";
import {
  applyCleanVersions,
  listQuarantine,
  previewCleanVersions,
  revertCleanVersions,
} from "../policies/cleanVersionStore.ts";
import { processPendingCleanReplacements } from "../policies/cleanReplacementProcessor.ts";
import { ensureBeetsDiscovery, forkRegistry } from "../service.ts";
import { spaceGateStatus } from "../spaceGate/gate.ts";
import {
  DuplicateMergeError,
  findDuplicates,
  mergeAlbums,
  mergeArtists,
} from "../maintenance/duplicates.ts";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function toJson(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toJson(inner)]));
  return String(value);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function failure<E extends AppEnv>(c: Context<E>, error: unknown) {
  if (error instanceof ChangeRunError || error instanceof BeetsJobStateError)
    return c.json({ error: error.message }, error.status);
  if (error instanceof StaleRowError) return c.json({ error: error.message }, 409);
  if (error instanceof DuplicateMergeError) return c.json({ error: error.message }, error.status);
  return c.json({ error: errorText(error) }, 400);
}

const anyObject = v.record(v.string(), v.unknown());
const approval = v.object({
  runId: v.pipe(v.number(), v.integer(), v.minValue(1)),
  hash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
});
const runIdParam = v.object({ runId: v.pipe(v.string(), v.regex(/^\d{1,10}$/)) });
const settingKey = v.object({
  key: v.picklist(["versionType", "cleanVersion", "beetsJobs", "spaceGate"]),
});
const idList = v.pipe(v.array(v.pipe(v.number(), v.integer())), v.maxLength(5000));
const cleanRequest = v.object({
  action: v.picklist(["removeFromPlaylists", "hide", "flag"]),
  includeMedium: v.optional(v.boolean(), false),
  include: v.optional(idList, []),
  exclude: v.optional(idList, []),
  moveFiles: v.optional(v.boolean(), false),
});
const cleanProcessRequest = v.object({
  trackIds: v.optional(idList, []),
  dryRun: v.optional(v.boolean(), false),
});
const jobRequest = v.object({
  kind: v.picklist(BEETS_JOB_KINDS),
  query: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(50)), []),
  paths: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(4096))), v.maxLength(200)), []),
  includeMove: v.optional(v.boolean(), false),
});

function forkSettingsView() {
  const db = getForkDb();
  return {
    versionType: toJson(readForkSetting(db, "versionType")),
    cleanVersion: toJson(readForkSetting(db, "cleanVersion")),
    beetsJobs: toJson(readForkSetting(db, "beetsJobs")),
    spaceGate: toJson(readForkSetting(db, "spaceGate")),
  };
}

async function jobDeps() {
  return {
    discovery: await ensureBeetsDiscovery(),
    registry: forkRegistry(),
    dataDir: forkDataDir(),
  };
}

async function beetsJobsView() {
  const deps = await jobDeps();
  const plugins = buildJobOverlay(getForkDb(), deps).overlay.plugins ?? [];
  const loaded = deps.discovery.probe?.plugins ?? [];
  const installed = deps.discovery.installed?.notEnabled ?? [];
  return {
    runnable: deps.discovery.location !== null,
    jobs: BEETS_JOB_KINDS.map((kind) => {
      const spec = BEETS_JOBS[kind];
      return {
        kind,
        label: spec.label,
        description: spec.description,
        plugin: spec.plugin,
        hasDryRun: spec.pretend !== null,
        takesPaths: spec.takesPaths,
        available: !spec.plugin || plugins.includes(spec.plugin),
      };
    }),
    stepPlugins: [...new Set([...loaded, ...installed])].sort(),
    recent: toJson(recentBeetsJobs(getForkDb())),
  };
}

export default new Hono<AppEnv>()
  .get("/settings", requireAuth, requireAdmin, (c) => c.json(forkSettingsView(), 200))
  .put(
    "/settings/:key",
    requireAuth,
    requireAdmin,
    validate("param", settingKey),
    validate("json", anyObject),
    (c) => {
      writeForkSetting(getForkDb(), c.req.valid("param").key, c.req.valid("json"));
      return c.json(forkSettingsView(), 200);
    },
  )
  .put(
    "/metadata-providers-order",
    requireAuth,
    requireAdmin,
    validate(
      "json",
      v.object({ order: v.pipe(v.array(v.pipe(v.string(), v.maxLength(100))), v.maxLength(200)) }),
    ),
    async (c) => {
      await ensureBeetsDiscovery();
      const registry = forkRegistry();
      const { order } = c.req.valid("json");
      const unknownId = order.find((id) => !registry.get(id));
      if (unknownId) return c.json({ error: `Unknown metadata provider: ${unknownId}` }, 400);
      order.forEach((id, index) => {
        const provider = registry.get(id);
        if (provider)
          providerSettingsStore().write(id, { priority: index * 10 }, provider.defaults);
      });
      return c.json({ ok: true }, 200);
    },
  )
  // --- Duplicate artist/album cleanup ---------------------------------------
  .get("/duplicates", requireAuth, requireAdmin, (c) =>
    c.json({ report: toJson(findDuplicates(aurralDb())) }, 200),
  )
  .post(
    "/duplicates/merge",
    requireAuth,
    requireAdmin,
    validate(
      "json",
      v.object({
        kind: v.picklist(["artist", "album"]),
        keepId: v.pipe(v.number(), v.integer(), v.minValue(1)),
        mergeIds: v.pipe(
          v.array(v.pipe(v.number(), v.integer(), v.minValue(1))),
          v.minLength(1),
          v.maxLength(100),
        ),
      }),
    ),
    (c) => {
      try {
        const body = c.req.valid("json");
        const result =
          body.kind === "artist"
            ? mergeArtists(aurralDb(), body)
            : mergeAlbums(aurralDb(), body);
        refreshLibraryViews(
          body.kind === "artist"
            ? { artists: [body.keepId] }
            : { albums: [body.keepId] },
        );
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  // --- Catalog fallback (MB empty or missing -> other enabled providers) ----
  .get(
    "/catalog",
    requireAuth,
    validate(
      "query",
      v.object({
        artist: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300)),
        refresh: v.optional(v.picklist(["1", "0"]), "0"),
      }),
    ),
    async (c) => {
      const { artist, refresh } = c.req.valid("query");
      await ensureBeetsDiscovery();
      const resolution = await resolveArtistCatalog(forkRegistry(), artist, {
        signal: c.req.raw.signal,
        cacheDb: getForkDb(),
        refresh: refresh === "1",
      });
      return c.json({ catalog: toJson(resolution) }, 200);
    },
  )
  // --- Temp-folder space gate (always on; only its numbers are settings) ---
  .get("/space-gate", requireAuth, (c) => c.json({ spaceGate: toJson(spaceGateStatus()) }, 200))
  // --- Beets jobs ---------------------------------------------------------
  .get("/beets/jobs", requireAuth, requireAdmin, async (c) => c.json(await beetsJobsView(), 200))
  .post(
    "/beets/jobs/preview",
    requireAuth,
    requireAdmin,
    validate("json", jobRequest),
    async (c) => {
      try {
        const preview = await previewBeetsJob(getForkDb(), c.req.valid("json"), await jobDeps());
        return c.json({ preview: toJson(preview) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .post(
    "/beets/jobs/approve",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ jobId: approval.entries.runId, hash: approval.entries.hash })),
    async (c) => {
      try {
        const started = await approveBeetsJob(getForkDb(), c.req.valid("json"), await jobDeps());
        started.done.catch((error: unknown) =>
          logger.warn("fork", "Beets job failed", { message: errorText(error) }),
        );
        return c.json({ runId: started.runId }, 202);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .post(
    "/beets/jobs/:runId/discard",
    requireAuth,
    requireAdmin,
    validate("param", runIdParam),
    (c) => {
      try {
        discardBeetsJob(getForkDb(), Number(c.req.valid("param").runId));
        return c.json({ ok: true }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .get("/beets/runs/:runId/log", requireAuth, requireAdmin, validate("param", runIdParam), (c) => {
    try {
      return c.json({ lines: beetsRunLog(getForkDb(), Number(c.req.valid("param").runId)) }, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  // --- ID correction -------------------------------------------------------
  .get("/id-correction", requireAuth, requireAdmin, (c) =>
    c.json({ runs: toJson(listChangeRuns(getForkDb(), "idCorrection")) }, 200),
  )
  .post("/id-correction/preview", requireAuth, requireAdmin, validate("json", anyObject), (c) => {
    try {
      const preview = previewIdCorrection(
        getForkDb(),
        aurralDb(),
        parseIdCorrectionOptions(c.req.valid("json")),
      );
      return c.json({ preview: toJson(preview) }, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  .post("/id-correction/apply", requireAuth, requireAdmin, validate("json", approval), (c) => {
    try {
      return c.json(
        {
          result: toJson(
            applyIdCorrection(getForkDb(), aurralDb(), c.req.valid("json"), refreshLibraryViews),
          ),
        },
        200,
      );
    } catch (error) {
      return failure(c, error);
    }
  })
  .post(
    "/id-correction/:runId/revert",
    requireAuth,
    requireAdmin,
    validate("param", runIdParam),
    (c) => {
      try {
        const result = revertIdCorrection(
          getForkDb(),
          aurralDb(),
          Number(c.req.valid("param").runId),
          refreshLibraryViews,
        );
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  // --- /run/media path fix --------------------------------------------------
  .get("/path-fix", requireAuth, requireAdmin, (c) =>
    c.json({ runs: toJson(listChangeRuns(getForkDb(), "pathFix")) }, 200),
  )
  .post("/path-fix/preview", requireAuth, requireAdmin, validate("json", anyObject), (c) => {
    try {
      const preview = previewPathFix(
        getForkDb(),
        aurralDb(),
        parsePathFixOptions(c.req.valid("json")),
      );
      return c.json({ preview: toJson(preview) }, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  .post("/path-fix/apply", requireAuth, requireAdmin, validate("json", approval), (c) => {
    try {
      const result = applyPathFix(getForkDb(), aurralDb(), c.req.valid("json"));
      refreshLibraryViews();
      return c.json({ result: toJson(result) }, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  .post(
    "/path-fix/:runId/revert",
    requireAuth,
    requireAdmin,
    validate("param", runIdParam),
    (c) => {
      try {
        const result = revertPathFix(getForkDb(), aurralDb(), Number(c.req.valid("param").runId));
        refreshLibraryViews();
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  // --- Clean-version stripping ------------------------------------------------
  .get("/clean-versions", requireAuth, requireAdmin, (c) =>
    c.json(
      {
        runs: toJson(listChangeRuns(getForkDb(), "cleanVersion", 5)),
        quarantine: toJson(listQuarantine(getForkDb())),
      },
      200,
    ),
  )
  .post(
    "/clean-versions/preview",
    requireAuth,
    requireAdmin,
    validate("json", cleanRequest),
    async (c) => {
      try {
        const preview = await previewCleanVersions(getForkDb(), aurralDb(), c.req.valid("json"));
        return c.json({ preview: toJson(preview) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .post(
    "/clean-versions/apply",
    requireAuth,
    requireAdmin,
    validate("json", approval),
    async (c) => {
      try {
        const result = applyCleanVersions(getForkDb(), aurralDb(), c.req.valid("json"), {
          libraryRoot: libraryRoot(),
        });
        // Flagged tracks start replacing themselves right away: hold back
        // tracks whose explicit twin is already in the library, otherwise
        // start an explicit-only download search in the background.
        let replacements: Awaited<ReturnType<typeof processPendingCleanReplacements>> | null =
          null;
        if (result.status === "applied") {
          try {
            replacements = await processPendingCleanReplacements({
              forkDb: getForkDb(),
              aurralDb: aurralDb(),
              libraryRoot: libraryRoot(),
            });
          } catch (error) {
            logger.warn("fork", "clean-version replacement pass after apply failed", {
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        refreshLibraryViews();
        return c.json({ result: toJson({ ...result, replacements }) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .post(
    "/clean-versions/:runId/revert",
    requireAuth,
    requireAdmin,
    validate("param", runIdParam),
    (c) => {
      try {
        const result = revertCleanVersions(
          getForkDb(),
          aurralDb(),
          Number(c.req.valid("param").runId),
        );
        refreshLibraryViews();
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .post(
    "/clean-versions/process-replacements",
    requireAuth,
    requireAdmin,
    validate("json", cleanProcessRequest),
    async (c) => {
      try {
        const body = c.req.valid("json");
        const result = await processPendingCleanReplacements({
          forkDb: getForkDb(),
          aurralDb: aurralDb(),
          libraryRoot: libraryRoot(),
          trackIds: body.trackIds.length > 0 ? body.trackIds : undefined,
          dryRun: body.dryRun === true,
        });
        if (body.dryRun !== true) refreshLibraryViews();
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  );
