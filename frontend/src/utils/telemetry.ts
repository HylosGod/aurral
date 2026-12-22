// Client-side telemetry for the debug logging pipeline. Events are batched and
// sent to /logs/client, where they land in the same structured log as server
// entries. Correlation is by session id (one per app launch), device id
// (persistent) and the server's X-Request-Id on failed requests.
//
// Debug-only for now: nothing here changes playback or the UI.

import { logsClient } from "./api/clients/logs.ts";

export type ClientEventKind =
  | "error"
  | "rejection"
  | "react"
  | "console"
  | "network"
  | "websocket"
  | "playback"
  | "lifecycle"
  | "native";

export type ClientEventInput = {
  kind: ClientEventKind;
  level?: "debug" | "info" | "warn" | "error";
  at?: number;
  name?: string;
  message: string;
  stack?: string;
  requestId?: string;
  details?: Record<string, unknown>;
};

type ClientEvent = ClientEventInput & {
  at: number;
  sessionId: string;
  deviceId: string;
  platform: "web" | "android" | "ios" | "desktop" | "unknown";
  appVersion: string;
  page: string;
};

declare global {
  interface Window {
    __aurralNativeLog?: (entry: {
      level?: string;
      message?: string;
      source?: string;
      line?: number;
    }) => void;
    __aurralNativeCrash?: (stack: string) => void;
  }
}

const MAX_QUEUE = 120;
const FLUSH_DELAY_MS = 5000;
const queue: ClientEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let sending = false;
let installed = false;
let cachedSession: string | null = null;
let cachedDevice: string | null = null;

const randomId = () => crypto.randomUUID();

const storedId = (storage: Storage | undefined, key: string) => {
  try {
    const existing = storage?.getItem(key);
    if (existing) return existing;
    const next = randomId();
    storage?.setItem(key, next);
    return next;
  } catch {
    return randomId();
  }
};

const sessionId = () =>
  (cachedSession ??=
    typeof sessionStorage === "undefined"
      ? randomId()
      : storedId(sessionStorage, "aurral:telemetry-session"));

const deviceId = () =>
  (cachedDevice ??=
    typeof localStorage === "undefined"
      ? randomId()
      : storedId(localStorage, "aurral:telemetry-device"));

const platform = (): ClientEvent["platform"] => {
  if (typeof navigator === "undefined") return "unknown";
  if (/AurralAndroid/i.test(navigator.userAgent)) return "android";
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) return "ios";
  if (typeof window !== "undefined" && window.aurralDesktop) return "desktop";
  return "web";
};

const pagePath = () => {
  try {
    return String(window.location.pathname).slice(0, 500);
  } catch {
    return "";
  }
};

const pathOf = (url: string) => {
  try {
    return new URL(url, "http://local").pathname;
  } catch {
    return url.split("?")[0]?.slice(0, 300) ?? "";
  }
};

const requestUrl = (input: RequestInfo | URL) => {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
};

const requestMethod = (input: RequestInfo | URL, init: RequestInit | undefined) => {
  if (init?.method) return String(init.method).toUpperCase();
  return input instanceof Request ? input.method.toUpperCase() : "GET";
};

export const recordTelemetry = (event: ClientEventInput) => {
  queue.push({
    ...event,
    at: event.at ?? Date.now(),
    sessionId: sessionId(),
    deviceId: deviceId(),
    platform: platform(),
    appVersion: String(import.meta.env.VITE_APP_VERSION ?? "").slice(0, 80),
    page: pagePath(),
  });
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  // Errors are the interesting part of a crash report: send them now.
  if ((event.level ?? "error") === "error") {
    void flushTelemetry();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushTelemetry();
  }, FLUSH_DELAY_MS);
};

export async function flushTelemetry() {
  if (sending || queue.length === 0) return;
  sending = true;
  const events = queue.splice(0, 50);
  try {
    await logsClient.client.$post({ json: { events } });
  } catch {
    queue.unshift(...events);
    if (queue.length > MAX_QUEUE) queue.length = MAX_QUEUE;
  } finally {
    sending = false;
    if (queue.length && !flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushTelemetry();
      }, FLUSH_DELAY_MS);
    }
  }
}

/** Wrap fetch and browser lifecycle events once, at startup. */
export function installTelemetry() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  if (typeof window.fetch === "function") {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(requestUrl(input));
      // Never let the reporter observe itself.
      if (path.includes("/logs/client")) return nativeFetch(input, init);
      const method = requestMethod(input, init);
      const started = performance.now();
      try {
        const response = await nativeFetch(input, init);
        const ms = Math.round(performance.now() - started);
        if (!response.ok || ms > 7000) {
          recordTelemetry({
            kind: "network",
            level: response.ok ? "warn" : "error",
            message: `${method} ${path} ${response.status}`,
            requestId: response.headers.get("x-request-id") ?? undefined,
            details: { status: response.status, ms },
          });
        }
        return response;
      } catch (error) {
        recordTelemetry({
          kind: "network",
          level: "error",
          message: `${method} ${path} failed`,
          details: {
            ms: Math.round(performance.now() - started),
            error: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    };
  }

  const lifecycle = (message: string, level: "info" | "warn" = "info") =>
    recordTelemetry({ kind: "lifecycle", level, message });
  window.addEventListener("aurral:networkchange", () => lifecycle("network changed"));
  window.addEventListener("online", () => lifecycle("browser online"));
  window.addEventListener("offline", () => lifecycle("browser offline", "warn"));
  window.addEventListener("pagehide", () => {
    void flushTelemetry();
  });

  // A heartbeat gap means the UI thread froze or the app was suspended. The
  // next tick reports how long it was gone so a "halt" leaves a trace.
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    const visibility =
      typeof document === "undefined" ? "unknown" : document.visibilityState;
    if (gap > 45_000) {
      recordTelemetry({
        kind: "lifecycle",
        level: "warn",
        message: "client resumed after a gap",
        details: { gapMs: gap, visibility },
      });
      return;
    }
    recordTelemetry({
      kind: "lifecycle",
      level: "debug",
      message: "client heartbeat",
      details: {
        visibility,
        online: typeof navigator === "undefined" ? null : navigator.onLine,
      },
    });
  }, 30_000);

  // Android forwards WebView console warnings/errors here.
  window.__aurralNativeLog = (entry) =>
    recordTelemetry({
      kind: "console",
      level: entry.level === "error" ? "error" : "warn",
      message: String(entry.message ?? "").slice(0, 2000),
      details: { source: entry.source ?? null, line: entry.line ?? null },
    });
  window.__aurralNativeCrash = (stack) =>
    recordTelemetry({
      kind: "native",
      level: "error",
      message: "native crash",
      stack: String(stack).slice(0, 8000),
    });
}
