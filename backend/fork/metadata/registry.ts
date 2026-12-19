// Provider registry: holds every known provider module, reads user settings, and
// fans a query out to the ENABLED providers in parallel, merging by priority.
//
// Soulseek (slskd) is a download source, not a metadata source. It must never be
// registered here.

import type {
  MetadataProvider,
  ProviderArtist,
  ProviderCapability,
  ProviderContext,
  ProviderSettings,
} from "./types.ts";
import { ProviderNotConfiguredError } from "./types.ts";

export type SettingsReader = (providerId: string) => ProviderSettings | null;

/** Upper bound for one provider call; a stuck provider is reported, not awaited. */
const PROVIDER_CALL_TIMEOUT_MS = 30_000;

export type ProviderOutcome<T> =
  | { providerId: string; ok: true; value: T }
  | { providerId: string; ok: false; error: string };

export class ProviderRegistry {
  #providers = new Map<string, MetadataProvider>();
  #readSettings: SettingsReader;

  constructor(readSettings: SettingsReader) {
    this.#readSettings = readSettings;
  }

  register(provider: MetadataProvider) {
    if (this.#providers.has(provider.id)) {
      throw new Error(`Duplicate metadata provider id: ${provider.id}`);
    }
    this.#providers.set(provider.id, provider);
  }

  unregister(id: string) {
    return this.#providers.delete(id);
  }

  /**
   * Swap a whole group (e.g. every `beets:*` provider) for a fresh set, keeping
   * registration order stable for the rest. Used when Beets discovery changes.
   */
  replaceGroup(
    belongs: (provider: MetadataProvider) => boolean,
    providers: readonly MetadataProvider[],
  ) {
    for (const provider of [...this.#providers.values()]) {
      if (belongs(provider)) this.#providers.delete(provider.id);
    }
    for (const provider of providers) this.register(provider);
  }

  /** Every provider, for the settings UI (including disabled ones). */
  list() {
    return [...this.#providers.values()].map((provider) => ({
      provider,
      settings: this.settingsFor(provider),
    }));
  }

  get(id: string) {
    return this.#providers.get(id) ?? null;
  }

  settingsFor(provider: MetadataProvider): ProviderSettings {
    return (
      this.#readSettings(provider.id) ?? {
        ...provider.defaults,
        credentials: {},
        options: {},
      }
    );
  }

  missingCredentials(provider: MetadataProvider, settings: ProviderSettings) {
    return provider.requiredCredentials
      .filter((field) => !field.optional)
      .filter((field) => !settings.credentials[field.key]?.trim())
      .map((field) => field.key);
  }

  /** Enabled, fully configured providers with a capability, best priority first. */
  active(capability: ProviderCapability, { exclude = [] as string[] } = {}) {
    return [...this.#providers.values()]
      .filter((provider) => provider.capabilities.includes(capability))
      .filter((provider) => !exclude.includes(provider.id))
      .map((provider) => ({ provider, settings: this.settingsFor(provider) }))
      .filter(({ settings }) => settings.enabled)
      .filter(({ provider, settings }) => this.missingCredentials(provider, settings).length === 0)
      .sort((a, b) => a.settings.priority - b.settings.priority);
  }

  /**
   * Run `call` on every active provider for `capability` in parallel. Results
   * come back in priority order; failures are reported, never thrown, so one
   * broken provider cannot break the others.
   */
  async queryAll<T>(
    capability: ProviderCapability,
    call: (provider: MetadataProvider, ctx: ProviderContext) => Promise<T>,
    {
      signal,
      exclude,
      timeoutMs = PROVIDER_CALL_TIMEOUT_MS,
    }: { signal?: AbortSignal; exclude?: string[]; timeoutMs?: number } = {},
  ): Promise<ProviderOutcome<T>[]> {
    const active = this.active(capability, { exclude });
    return Promise.all(
      active.map(async ({ provider, settings }): Promise<ProviderOutcome<T>> => {
        const providerId = provider.id;
        // A provider that never settles must not hold the whole lookup open.
        const bounded = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
        const providerSignal = signal
          ? bounded
            ? AbortSignal.any([signal, bounded])
            : signal
          : (bounded ?? undefined);
        try {
          const missing = this.missingCredentials(provider, settings);
          if (missing.length) throw new ProviderNotConfiguredError(providerId, missing);
          return { providerId, ok: true, value: await call(provider, { settings, signal: providerSignal }) };
        } catch (error) {
          return { providerId, ok: false, error: errorMessage(error) };
        }
      }),
    );
  }
}

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Case/punctuation-insensitive key used to merge the same entity from several providers. */
export function mergeKey(...parts: (string | null | undefined)[]) {
  return parts
    .map((part) =>
      (part ?? "")
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    )
    .join("|");
}

/**
 * Merge lists from several providers (already in priority order). The first
 * provider to supply an entity wins its fields; later providers only add their
 * SourceRefs and fill fields the winner left empty.
 */
export function mergeByPriority<T extends { sources: { providerId: string }[] }>(
  lists: T[][],
  keyOf: (item: T) => string,
): T[] {
  const merged = new Map<string, T>();
  for (const list of lists) {
    for (const item of list) {
      const key = keyOf(item);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...item, sources: [...item.sources] });
        continue;
      }
      for (const [field, value] of Object.entries(item)) {
        const current = (existing as Record<string, unknown>)[field];
        if (field !== "sources" && (current === undefined || current === null || current === "")) {
          (existing as Record<string, unknown>)[field] = value;
        }
      }
      existing.sources.push(...item.sources);
    }
  }
  return [...merged.values()];
}

export const artistKey = (artist: ProviderArtist) => artist.mbid ?? mergeKey(artist.name);
