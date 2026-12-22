// Over-the-air update check for the Android shell. The WebView itself always
// comes from the server; this only replaces the native APK when a newer one
// has been published.

import { isRecord } from "../../../lib/isRecord.ts";
import { apiFetch, buildAuthenticatedApiUrl } from "./api/core.ts";

type AndroidUpdate = {
  versionCode: number;
  versionName: string;
  notes: string;
};

declare global {
  interface Window {
    AurralUpdate?: {
      versionCode: () => number;
      versionName: () => string;
      install: (url: string, versionName: string) => void;
    };
  }
}

let checking = false;

const readUpdate = (payload: unknown): AndroidUpdate | null => {
  if (!isRecord(payload) || !isRecord(payload.update)) return null;
  const update = payload.update;
  if (typeof update.versionCode !== "number" || typeof update.versionName !== "string") {
    return null;
  }
  return {
    versionCode: update.versionCode,
    versionName: update.versionName,
    notes: typeof update.notes === "string" ? update.notes : "",
  };
};

/** Ask the server once per launch whether the shell APK has a newer build. */
export async function checkAndroidUpdate() {
  const bridge = window.AurralUpdate;
  if (!bridge || checking) return;
  checking = true;
  try {
    const response = await apiFetch("/api/fork/android/update");
    if (!response.ok) return;
    const update = readUpdate(await response.json());
    if (!update || update.versionCode <= bridge.versionCode()) return;
    bridge.install(buildAuthenticatedApiUrl("/fork/android/update/apk"), update.versionName);
  } catch {
    // Offline or no update published: nothing to do.
  } finally {
    checking = false;
  }
}
