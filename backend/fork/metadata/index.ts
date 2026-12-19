// Entry point for fork metadata. The catalog fallback is served at GET /api/fork/catalog
// (fork route); upstream artist pages do not call it yet (see docs/FORK.md).

import { readProviderSettings } from "../db/providerSettings.ts";
import { CORE_PROVIDERS } from "./providers/index.ts";
import { ProviderRegistry, type SettingsReader } from "./registry.ts";

export function createProviderRegistry(readSettings: SettingsReader = readProviderSettings) {
  const registry = new ProviderRegistry(readSettings);
  for (const provider of CORE_PROVIDERS) registry.register(provider);
  return registry;
}

export { resolveArtistCatalog } from "./fallback.ts";
export type * from "./types.ts";
