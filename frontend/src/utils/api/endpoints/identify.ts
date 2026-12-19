import { isRecord } from "../../../../../lib/isRecord.ts";
import { apiFetch } from "../core.ts";

export type IdentifyLibraryMatch = {
  trackId: string | null;
  albumId: string | null;
  albumTitle: string | null;
  artistId: string | null;
  artistName: string | null;
  artistMbid: string | null;
};

export type IdentifyMatch = {
  score: number;
  title: string;
  artistName: string;
  albumTitle: string | null;
  artworkUrl: string | null;
  shazamUrl: string | null;
  library: IdentifyLibraryMatch | null;
};

const nullableString = (value: unknown) => value === null || typeof value === "string";

const isLibraryMatch = (value: unknown): value is IdentifyLibraryMatch =>
  isRecord(value) &&
  ["trackId", "albumId", "albumTitle", "artistId", "artistName", "artistMbid"].every((key) =>
    nullableString(value[key]),
  );

export const isIdentifyMatch = (value: unknown): value is IdentifyMatch =>
  isRecord(value) &&
  typeof value.score === "number" &&
  typeof value.title === "string" &&
  typeof value.artistName === "string" &&
  nullableString(value.albumTitle) &&
  nullableString(value.artworkUrl) &&
  nullableString(value.shazamUrl) &&
  (value.library === null || isLibraryMatch(value.library));

/** Send a short recorded clip; the server recognizes it with Shazam. */
export async function identifyAudio(clip: Blob, signal?: AbortSignal): Promise<IdentifyMatch[]> {
  const form = new FormData();
  form.append("audio", clip, "clip.webm");
  const response = await apiFetch("/api/identify", { method: "POST", body: form, signal });
  const payload: unknown = await response.json().catch(() => null);
  const data = isRecord(payload) ? payload : null;
  if (!response.ok) {
    const errorText = [data?.message, data?.error].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    throw new Error(errorText || `The server answered HTTP ${response.status}`);
  }
  return Array.isArray(data?.matches) ? data.matches.filter(isIdentifyMatch) : [];
}
