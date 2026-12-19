// Beets-backed providers: one per plugin the user's own Beets loaded
// (`beet version`), with id `beets:<plugin>`. They show up in the Metadata
// providers settings automatically, disabled until the user enables them,
// exactly like core providers (registry.list()).
//
// How they work: a Beets provider has no live query methods. Enabling it adds
// its plugin to the Aurral overlay for Beets runs (beetsConfig.ts reads
// `beetsPlugins`), and what Beets finds comes back through the Beets library
// sync (outside index). Their query-time `capabilities` are therefore empty, so
// the live cascade never calls them; `contributes` says what they add in Beets.

import { providerPlugins, type BeetsPluginInfo } from "../../beets/index.ts";
import type { MetadataProvider } from "../types.ts";

export const BEETS_PROVIDER_PREFIX = "beets:";
/** Beets providers sort after the core set unless the user reorders them. */
const BEETS_PRIORITY_BASE = 300;

export const isBeetsProvider = (provider: MetadataProvider) =>
  provider.origin === "beets" || provider.id.startsWith(BEETS_PROVIDER_PREFIX);

export function beetsProviderFor(
  info: BeetsPluginInfo,
  index: number,
  status: "loaded" | "installed" = "loaded",
): MetadataProvider {
  return {
    id: `${BEETS_PROVIDER_PREFIX}${info.name}`,
    displayName: `Beets: ${info.label}`,
    description:
      status === "installed"
        ? `${info.description} Installed in your Beets but not enabled in its config; turning it on here enables it only for Aurral's Beets runs (overlay), never in your own config.`
        : info.description,
    beetsStatus: status,
    capabilities: [],
    contributes: info.contributes,
    requiredCredentials: [],
    defaults: { enabled: false, priority: BEETS_PRIORITY_BASE + index },
    beetsPlugins: [info.name],
    origin: "beets",
  };
}

/**
 * One provider per metadata-relevant plugin (sources, enrichment,
 * unknown/third-party): loaded ones first, then installed-but-not-enabled ones.
 */
export function createBeetsProviders(
  loadedPlugins: readonly string[],
  installedNotEnabled: readonly string[] = [],
): MetadataProvider[] {
  const loaded = providerPlugins(loadedPlugins);
  const installed = providerPlugins(
    installedNotEnabled.filter((name) => !loadedPlugins.includes(name)),
  );
  return [
    ...loaded.map((info, index) => beetsProviderFor(info, index, "loaded")),
    ...installed.map((info, index) => beetsProviderFor(info, loaded.length + index, "installed")),
  ];
}
