// Small readers for the fork tools API. Its responses are plain JSON
// (backend/fork/routes/forkTools.ts toJson), so the UI reads them defensively.

import { readApiError } from "../utils/api/errors.ts";

export const errorText = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.error || failure.text || fallback;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const textOf = (value: unknown, fallback = "") =>
  typeof value === "string" ? value : fallback;

export const numberOf = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const stringsOf = (value: unknown) =>
  listOf(value).filter((entry): entry is string => typeof entry === "string");

const words = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

/** "3 tracks, 2 albums, 1 conflict" from a flat summary object. */
export function summaryText(summary: unknown) {
  return Object.entries(recordOf(summary))
    .filter(
      ([, value]) =>
        typeof value === "number" || typeof value === "string" || typeof value === "boolean",
    )
    .map(([key, value]) => `${words(key)}: ${String(value)}`)
    .join(", ");
}

/** One readable line per item of a preview sample. */
export function itemLine(item: unknown) {
  const record = recordOf(item);
  const target = textOf(record.target) || textOf(record.kind);
  const id = textOf(record.targetId) || String(record.trackId ?? record.id ?? "");
  const before = JSON.stringify(record.before ?? record.from ?? null);
  const after = JSON.stringify(record.after ?? record.to ?? null);
  const reason = textOf(record.reason) || textOf(record.message);
  if (reason) return `${target} ${id}: ${reason}`.trim();
  return `${target} ${id}: ${before} → ${after}`.trim();
}

export const logLines = (log: unknown) =>
  listOf(log).flatMap((entry) => {
    const message = textOf(recordOf(entry).message);
    return message ? [message] : [];
  });

export const formatTime = (seconds: unknown) => {
  const value = numberOf(seconds, 0);
  return value ? new Date(value * 1000).toLocaleString() : "";
};

/** SettingsActions status: an error wins over a success message. */
export function actionStatus(
  failure: unknown,
  message: string | null,
  fallback: string,
): { tone: "error" | "success"; message: string } | null {
  if (failure) return { tone: "error", message: errorText(failure, fallback) };
  return message ? { tone: "success", message } : null;
}
