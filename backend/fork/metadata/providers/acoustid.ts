// AcoustID fingerprinting (API key). Mirrors Beets' `chroma` plugin.
// Needs Chromaprint's `fpcalc` on PATH (or options.fpcalcPath); the fork never
// installs it. Flow: fpcalc -json <file> (execFile, no shell) -> POST
// https://api.acoustid.org/v2/lookup (meta=recordings+releasegroups).
// Rate limit: 3 req/s.

import { execFile } from "node:child_process";
import { createPacedClient, field, listOf, numberOf, textOf, type FetchFn } from "../http.ts";
import type { FingerprintMatch, MetadataProvider } from "../types.ts";
import { ProviderNotConfiguredError } from "../types.ts";

export type AcoustIdOptions = { fpcalcPath: string; minScore: number };

export type Fingerprinter = (
  fpcalcPath: string,
  filePath: string,
) => Promise<{ duration: number; fingerprint: string }>;

export const fpcalc: Fingerprinter = (fpcalcPath, filePath) =>
  new Promise((resolve, reject) => {
    execFile(
      fpcalcPath,
      ["-json", filePath],
      { timeout: 120_000, maxBuffer: 16 * 1024 ** 2 },
      (error, stdout) => {
        if (error) {
          reject(new Error(`fpcalc failed: ${error.message}`));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout);
          const duration = numberOf(field(parsed, "duration"));
          const fingerprint = textOf(field(parsed, "fingerprint"));
          if (!duration || !fingerprint) throw new Error("fpcalc returned no fingerprint");
          resolve({ duration, fingerprint });
        } catch (parseError) {
          reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
        }
      },
    );
  });

export function createAcoustidProvider({
  fetchFn,
  fingerprinter = fpcalc,
}: { fetchFn?: FetchFn; fingerprinter?: Fingerprinter } = {}): MetadataProvider {
  const client = createPacedClient({ name: "AcoustID", minIntervalMs: 340, fetchFn });
  return {
    id: "acoustid",
    displayName: "AcoustID fingerprinting",
    description:
      "Identifies files by their audio (Chromaprint), for untagged or mis-tagged downloads.",
    capabilities: ["fingerprint"],
    requiredCredentials: [
      {
        key: "apiKey",
        label: "Application API key",
        kind: "apiKey",
        secret: true,
        helpUrl: "https://acoustid.org/new-application",
      },
      {
        // AcoustID requires the user's own key for lookups from Jan 1, 2027,
        // alongside the application key. Optional until then.
        key: "userKey",
        label: "User API key",
        kind: "apiKey",
        secret: true,
        helpUrl: "https://acoustid.org/api-key",
        optional: true,
      },
    ],
    defaults: { enabled: false, priority: 10 },
    beetsPlugins: ["chroma"],

    async fingerprint(filePath, ctx) {
      const apiKey = ctx.settings.credentials.apiKey?.trim();
      if (!apiKey) throw new ProviderNotConfiguredError("acoustid", ["apiKey"]);
      const userKey = ctx.settings.credentials.userKey?.trim();
      const fpcalcPath = textOf(ctx.settings.options.fpcalcPath) ?? "fpcalc";
      const minScore = numberOf(ctx.settings.options.minScore) ?? 0.5;
      const { duration, fingerprint } = await fingerprinter(fpcalcPath, filePath);
      const body = new URLSearchParams({
        client: apiKey,
        ...(userKey && { user: userKey }),
        meta: "recordings releasegroups",
        duration: String(Math.round(duration)),
        fingerprint,
        format: "json",
      }).toString();
      const data = await client.json("https://api.acoustid.org/v2/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: ctx.signal,
        cacheKey: null,
        // Read the API's own error text instead of a bare HTTP status.
        okStatus: (status) => status === 200 || status === 400,
      });
      if (textOf(field(data, "status")) !== "ok") {
        const reason = textOf(field(field(data, "error"), "message")) ?? "lookup failed";
        throw new Error(`AcoustID: ${reason}`);
      }
      return listOf(field(data, "results")).flatMap((result): FingerprintMatch[] => {
        const score = numberOf(field(result, "score")) ?? 0;
        if (score < minScore) return [];
        const recordings = listOf(field(result, "recordings"));
        const id = textOf(field(result, "id")) ?? "";
        if (recordings.length === 0)
          return [
            {
              score,
              recordingMbid: null,
              track: null,
              sources: [{ providerId: "acoustid", externalId: id }],
            },
          ];
        return recordings.map((recording) => ({
          score,
          recordingMbid: textOf(field(recording, "id")),
          track: {
            title: textOf(field(recording, "title")) ?? "",
            artistName: textOf(field(listOf(field(recording, "artists"))[0], "name")) ?? "",
            albumTitle: textOf(field(listOf(field(recording, "releasegroups"))[0], "title")),
            durationMs: (numberOf(field(recording, "duration")) ?? 0) * 1000 || null,
            mbid: textOf(field(recording, "id")),
            sources: [
              { providerId: "acoustid", externalId: id, url: `https://acoustid.org/track/${id}` },
            ],
          },
          sources: [
            { providerId: "acoustid", externalId: id, url: `https://acoustid.org/track/${id}` },
          ],
        }));
      });
    },
  };
}

export const acoustidProvider = createAcoustidProvider();
