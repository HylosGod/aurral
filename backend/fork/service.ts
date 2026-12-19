// Fork runtime state: the metadata provider registry (core + Beets providers)
// and the cached Beets discovery. Imported by fork routes and the nightly
// scheduler; nothing runs at import time.

import {
  detectBeetExecutable,
  discoverBeets,
  discoveryCacheKey,
  groupBeetsPlugins,
  type BeetsDiscovery,
} from "./beets/index.ts";
import { getForkDb } from "./db/forkDb.ts";
import { createProviderRegistry } from "./metadata/index.ts";
import { createBeetsProviders, isBeetsProvider } from "./metadata/providers/beets.ts";
import type { ProviderRegistry } from "./metadata/registry.ts";
import { autoEnableOnce, readBeetsSource } from "./outsideIndex/store.ts";

let registry: ProviderRegistry | null = null;
let discovery: BeetsDiscovery | null = null;
let discoveryKey: string | null = null;
let inflight: Promise<BeetsDiscovery> | null = null;

export function forkRegistry() {
  registry ??= createProviderRegistry();
  return registry;
}

/** Register one `beets:<plugin>` provider per plugin the user's Beets loaded. */
export function applyBeetsDiscovery(target: ProviderRegistry, result: BeetsDiscovery) {
  target.replaceGroup(
    isBeetsProvider,
    createBeetsProviders(result.probe?.plugins ?? [], result.installed?.notEnabled ?? []),
  );
}

/**
 * Probe the user's Beets (read-only `beet version` / `beet config`) unless the
 * cached result is still valid for the same executable, mtime and settings.
 */
export function ensureBeetsDiscovery({ force = false } = {}): Promise<BeetsDiscovery> {
  const db = getForkDb();
  const { connector } = readBeetsSource(db).settings;
  const key = discoveryCacheKey(connector, detectBeetExecutable(connector));
  if (!force && discovery && key === discoveryKey) return Promise.resolve(discovery);
  inflight ??= discoverBeets(connector)
    .then((result) => {
      discovery = result;
      discoveryKey = key;
      applyBeetsDiscovery(forkRegistry(), result);
      if (result.probe && !result.error) autoEnableOnce(db);
      return result;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Discovery as shown on the settings page (no secrets; paths only). */
export function beetsDiscoveryReport(result: BeetsDiscovery) {
  const probe = result.probe ?? { version: null, pythonVersion: null, plugins: [], warnings: [] };
  const location = result.location ?? { path: null, foundVia: null, container: null };
  return {
    mode: result.mode,
    found: result.location !== null,
    path: location.path,
    foundVia: location.foundVia,
    container: location.container ?? null,
    version: probe.version,
    pythonVersion: probe.pythonVersion,
    plugins: groupBeetsPlugins(probe.plugins),
    configuredPlugins: result.configuredPlugins,
    disabledPlugins: result.disabledPlugins,
    installedNotEnabled: result.installed?.notEnabled ?? [],
    installedVia: result.installed?.via ?? [],
    beetsLibraryDbPath: result.beetsLibraryDbPath,
    libraryDbPath: result.libraryDbPath,
    musicDirectory: result.musicDirectory,
    warnings: [...probe.warnings, ...(result.installed?.warnings ?? [])],
    error: result.error,
    checkedAt: result.checkedAt,
  };
}
