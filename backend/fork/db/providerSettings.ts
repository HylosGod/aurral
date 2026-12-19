// Provider settings wired to fork.db and Aurral's own settings encryption key
// (the same AES-256-GCM key upstream uses for integration secrets).
// Credentials are encrypted at rest; storing refuses if encryption is unavailable.

import { decryptWithKey, encryptWithKey } from "../../config/encryption.ts";
import { getSettingsEncryptionKey } from "../../db/helpers/settings.ts";
import type { SettingsReader } from "../metadata/registry.ts";
import { getForkDb } from "./forkDb.ts";
import {
  createProviderSettingsStore,
  type Cipher,
  type ProviderSettingsStore,
} from "./providerSettingsStore.ts";

const ENCRYPTED_PREFIX = "AURRAL_ENC:";

export const aurralCipher: Cipher = {
  encrypt(plain) {
    const encrypted = encryptWithKey(plain, getSettingsEncryptionKey());
    if (!encrypted?.startsWith(ENCRYPTED_PREFIX)) {
      throw new Error(
        "Settings encryption key is unavailable; refusing to store secrets in plain text.",
      );
    }
    return encrypted;
  },
  decrypt(stored) {
    const plain = decryptWithKey(stored, getSettingsEncryptionKey());
    return plain && !plain.startsWith(ENCRYPTED_PREFIX) ? plain : null;
  },
};

let store: ProviderSettingsStore | null = null;

export function providerSettingsStore() {
  store ??= createProviderSettingsStore(getForkDb(), aurralCipher);
  return store;
}

export const readProviderSettings: SettingsReader = (providerId) =>
  providerSettingsStore().read(providerId);
