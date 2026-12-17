// Last failure per metadata provider, kept in process memory so the settings
// UI can say which source is down instead of silently showing fewer results.
// Nothing here is persisted: a restart starts clean.

export type ProviderOutage = { providerId: string; error: string; at: number };

const outages = new Map<string, { error: string; at: number }>();

export function recordProviderFailure(providerId: string, error: unknown): void {
  outages.set(providerId, {
    error: error instanceof Error ? error.message : String(error),
    at: Date.now(),
  });
}

export function recordProviderSuccess(providerId: string): void {
  outages.delete(providerId);
}

export function providerOutages(): ProviderOutage[] {
  return [...outages.entries()].map(([providerId, value]) => ({ providerId, ...value }));
}
