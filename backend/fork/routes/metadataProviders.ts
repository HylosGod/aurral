// Fork settings API: metadata providers (core + Beets) and the Beets outside
// index. Mounted from backend/routes/api.ts (one listed wiring point).
// Admin only. Secrets are write-only: responses say which credential keys are
// set, never their values.

import { Hono, type Context } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth } from "../../middleware/guards.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { getForkDb } from "../db/forkDb.ts";
import { providerSettingsStore } from "../db/providerSettings.ts";
import type { MetadataProvider, ProviderSettings } from "../metadata/types.ts";
import { resolveArtistCredit } from "../metadata/artistCreditResolution.ts";
import { applyBeetsSync, previewBeetsSync, StalePreviewError } from "../outsideIndex/beetsSync.ts";
import {
  readBeetsSource,
  recentRuns,
  updateBeetsSource,
  type BeetsSourceSettings,
} from "../outsideIndex/store.ts";
import { beetsDiscoveryReport, ensureBeetsDiscovery, forkRegistry } from "../service.ts";
import forkTools from "./forkTools.ts";
import accessRequests from "./accessRequests.ts";
import androidUpdates from "./androidUpdates.ts";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function toJson(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toJson(inner)]));
  }
  return String(value);
}

function providerView(provider: MetadataProvider, settings: ProviderSettings) {
  const registry = forkRegistry();
  return {
    id: provider.id,
    displayName: provider.displayName,
    description: provider.description,
    origin: provider.origin ?? "core",
    capabilities: [...provider.capabilities],
    contributes: [...(provider.contributes ?? [])],
    beetsStatus: provider.beetsStatus ?? null,
    beetsPlugins: [...provider.beetsPlugins],
    requiredCredentials: provider.requiredCredentials.map((field) => ({
      key: field.key,
      label: field.label,
      kind: field.kind,
      secret: field.secret,
      helpUrl: field.helpUrl ?? null,
      optional: field.optional === true,
    })),
    enabled: settings.enabled,
    priority: settings.priority,
    options: toJson(settings.options),
    credentialsSet: Object.keys(settings.credentials).filter((key) => settings.credentials[key]),
    missingCredentials: registry.missingCredentials(provider, settings),
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function listProviders() {
  const discovery = await ensureBeetsDiscovery();
  const providers = forkRegistry()
    .list()
    .map(({ provider, settings }) => providerView(provider, settings))
    .sort((a, b) => a.priority - b.priority);
  return { providers, beets: beetsDiscoveryReport(discovery) };
}

function beetsSourceView() {
  const db = getForkDb();
  const source = readBeetsSource(db);
  return {
    enabled: source.enabled,
    autoEnabledAt: source.autoEnabledAt,
    lastSyncedAt: source.lastSyncedAt,
    settings: toJson(source.settings),
    runs: toJson(recentRuns(db, source.id)),
  };
}

const providerPatch = v.object({
  enabled: v.optional(v.boolean()),
  priority: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000))),
  options: v.optional(v.record(v.string(), v.unknown())),
  credentials: v.optional(v.record(v.string(), v.nullable(v.pipe(v.string(), v.maxLength(4096))))),
});

const creditPreviewInput = v.object({
  credit: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
});

const hour = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(23));
const pathText = v.pipe(v.string(), v.trim(), v.maxLength(4096));
const beetsSettingsSchema = v.object({
  connector: v.object({
    mode: v.optional(v.picklist(["auto", "executable", "container", "mountOnly"]), "auto"),
    beetPath: pathText,
    venvPath: pathText,
    userConfigPath: pathText,
    readEffectiveConfig: v.boolean(),
    containerRuntime: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200)), "podman"),
    containerName: v.optional(
      v.pipe(v.string(), v.trim(), v.regex(/^([A-Za-z0-9][A-Za-z0-9_.-]{0,127})?$/)),
      "",
    ),
    containerPathMappings: v.optional(
      v.pipe(v.array(v.object({ from: pathText, to: pathText })), v.maxLength(20)),
      [],
    ),
    mountConfigDir: v.optional(pathText, ""),
    probeInstalledPlugins: v.optional(v.boolean(), false),
  }),
  libraryDbPath: pathText,
  pathMappings: v.pipe(v.array(v.object({ from: pathText, to: pathText })), v.maxLength(20)),
  schedule: v.variant("kind", [
    v.object({ kind: v.literal("nightlyWindow"), startHour: hour, endHour: hour }),
    v.object({
      kind: v.literal("morningAt"),
      hour,
      minute: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(59)),
    }),
    v.object({ kind: v.literal("off") }),
  ]),
  autoApply: v.boolean(),
  excludeBeetsFolders: v.optional(v.boolean(), false),
  beetsFolders: v.optional(v.pipe(v.array(pathText), v.maxLength(20)), []),
});
const beetsSourcePatch = v.object({
  enabled: v.optional(v.boolean()),
  settings: v.optional(beetsSettingsSchema),
});

function failure<E extends AppEnv>(c: Context<E>, error: unknown) {
  if (error instanceof StalePreviewError) return c.json({ error: error.message }, 409);
  return c.json({ error: errorText(error) }, 400);
}

export default new Hono<AppEnv>()
  .basePath("/fork")
  .route("/", forkTools)
  .route("/", accessRequests)
  .route("/", androidUpdates)
  .get("/metadata-providers", requireAuth, requireAdmin, async (c) =>
    c.json(await listProviders(), 200),
  )
  .post(
    "/artist-credit/preview",
    requireAuth,
    requireAdmin,
    validate("json", creditPreviewInput),
    async (c) => {
      const search = async (query: string) => {
        const outcomes = await forkRegistry().queryAll(
          "artistSearch",
          (provider, ctx) =>
            provider.searchArtists ? provider.searchArtists(query, ctx) : Promise.resolve([]),
          { timeoutMs: 8000 },
        );
        return outcomes.map((outcome) =>
          outcome.ok
            ? { providerId: outcome.providerId, names: outcome.value.map((artist) => artist.name) }
            : { providerId: outcome.providerId, names: [], error: outcome.error },
        );
      };
      return c.json(await resolveArtistCredit(c.req.valid("json").credit, search), 200);
    },
  )
  .get("/metadata-providers/status", requireAuth, requireAdmin, async (c) => {
    const { providerOutages } = await import("../metadata/providerHealth.ts");
    const active = Object.fromEntries(
      (["artistSearch", "artistCatalog", "albumLookup", "trackLookup", "art", "genres", "lyrics", "fingerprint"] as const).map(
        (capability) => [capability, forkRegistry().active(capability).map(({ provider }) => provider.id)],
      ),
    );
    return c.json({ outages: providerOutages(), active }, 200);
  })
  .post("/metadata-providers/beets/refresh", requireAuth, requireAdmin, async (c) => {
    await ensureBeetsDiscovery({ force: true });
    return c.json(await listProviders(), 200);
  })
  .get("/metadata-providers/:id", requireAuth, requireAdmin, async (c) => {
    await ensureBeetsDiscovery();
    const registry = forkRegistry();
    const provider = registry.get(c.req.param("id"));
    if (!provider) return c.json({ error: "Unknown metadata provider" }, 404);
    return c.json({ provider: providerView(provider, registry.settingsFor(provider)) }, 200);
  })
  .put(
    "/metadata-providers/:id",
    requireAuth,
    requireAdmin,
    validate("json", providerPatch),
    async (c) => {
      await ensureBeetsDiscovery();
      const provider = forkRegistry().get(c.req.param("id"));
      if (!provider) return c.json({ error: "Unknown metadata provider" }, 404);
      const patch = c.req.valid("json");
      const allowed = new Set(provider.requiredCredentials.map((field) => field.key));
      const unknownKey = Object.keys(patch.credentials ?? {}).find((key) => !allowed.has(key));
      if (unknownKey) return c.json({ error: `Unknown credential: ${unknownKey}` }, 400);
      try {
        const settings = providerSettingsStore().write(provider.id, patch, provider.defaults);
        return c.json({ provider: providerView(provider, settings) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  )
  .get("/outside-index/beets", requireAuth, requireAdmin, (c) => c.json(beetsSourceView(), 200))
  .put(
    "/outside-index/beets",
    requireAuth,
    requireAdmin,
    validate("json", beetsSourcePatch),
    async (c) => {
      const patch = c.req.valid("json");
      const settings: BeetsSourceSettings | undefined = patch.settings;
      updateBeetsSource(getForkDb(), { enabled: patch.enabled, settings });
      if (!settings) return c.json(beetsSourceView(), 200);
      const discovery = await ensureBeetsDiscovery({ force: true });
      // Scans run synchronously and can't wait on discovery, so "exclude Beets
      // folders" with no folders listed stores Beets' music directory now.
      if (settings.excludeBeetsFolders && settings.beetsFolders.length === 0) {
        if (!discovery.musicDirectory)
          return c.json(
            { error: "Beets' music folder isn't known yet; list the folders to leave out." },
            400,
          );
        updateBeetsSource(getForkDb(), {
          settings: { ...settings, beetsFolders: [discovery.musicDirectory] },
        });
      }
      return c.json(beetsSourceView(), 200);
    },
  )
  .post("/outside-index/beets/preview", requireAuth, requireAdmin, async (c) => {
    try {
      const discovery = await ensureBeetsDiscovery();
      const preview = await previewBeetsSync(getForkDb(), { discovery });
      return c.json({ preview }, 200);
    } catch (error) {
      return failure(c, error);
    }
  })
  .post(
    "/outside-index/beets/apply",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ hash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)) })),
    async (c) => {
      try {
        const discovery = await ensureBeetsDiscovery();
        const result = await applyBeetsSync(getForkDb(), c.req.valid("json").hash, { discovery });
        return c.json({ result: toJson(result) }, 200);
      } catch (error) {
        return failure(c, error);
      }
    },
  );
