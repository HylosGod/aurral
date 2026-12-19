// Provider settings in fork.db, with credentials encrypted at rest. The
// encryption functions and key are injected, so this file has no upstream
// imports and tests can use a throwaway key. providerSettings.ts wires it to
// Aurral's own settings key (backend/config/encryption.ts).

import type Database from "better-sqlite3";
import type { ProviderSettings } from "../metadata/types.ts";

type Row = {
  provider_id: string;
  enabled: number;
  priority: number;
  credentials_encrypted: string | null;
  options_json: string;
};

export type Cipher = {
  encrypt(plain: string): string;
  /** Returns null when the value can't be decrypted with the current key. */
  decrypt(stored: string): string | null;
};

export type ProviderSettingsPatch = {
  enabled?: boolean;
  priority?: number;
  options?: Record<string, unknown>;
  /** Set a value to store it, "" or null to clear it; omitted keys stay as they are. */
  credentials?: Record<string, string | null>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseObject(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function stringValues(record: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(record).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function createProviderSettingsStore(db: Database.Database, cipher: Cipher) {
  const select = db.prepare<[string], Row>(
    "SELECT provider_id, enabled, priority, credentials_encrypted, options_json FROM fork_provider_settings WHERE provider_id = ?",
  );
  const upsert = db.prepare(
    `INSERT INTO fork_provider_settings (provider_id, enabled, priority, credentials_encrypted, options_json, updated_at)
     VALUES (?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(provider_id) DO UPDATE SET enabled = excluded.enabled, priority = excluded.priority,
       credentials_encrypted = excluded.credentials_encrypted, options_json = excluded.options_json,
       updated_at = excluded.updated_at`,
  );

  const credentialsOf = (row: Row) => {
    if (!row.credentials_encrypted) return {};
    const plain = cipher.decrypt(row.credentials_encrypted);
    return plain === null ? {} : stringValues(parseObject(plain));
  };

  const read = (providerId: string): ProviderSettings | null => {
    const row = select.get(providerId);
    if (!row) return null;
    return {
      enabled: row.enabled === 1,
      priority: row.priority,
      credentials: credentialsOf(row),
      options: parseObject(row.options_json),
    };
  };

  const write = (
    providerId: string,
    patch: ProviderSettingsPatch,
    defaults: Pick<ProviderSettings, "enabled" | "priority">,
  ): ProviderSettings => {
    const current = read(providerId) ?? { ...defaults, credentials: {}, options: {} };
    const credentials = { ...current.credentials };
    for (const [key, value] of Object.entries(patch.credentials ?? {})) {
      if (value === null || value === "") delete credentials[key];
      else credentials[key] = value;
    }
    const next: ProviderSettings = {
      enabled: patch.enabled ?? current.enabled,
      priority: patch.priority ?? current.priority,
      credentials,
      options: patch.options ?? current.options,
    };
    const encrypted = Object.keys(credentials).length
      ? cipher.encrypt(JSON.stringify(credentials))
      : null;
    upsert.run(
      providerId,
      next.enabled ? 1 : 0,
      next.priority,
      encrypted,
      JSON.stringify(next.options),
    );
    return next;
  };

  return { read, write };
}

export type ProviderSettingsStore = ReturnType<typeof createProviderSettingsStore>;
