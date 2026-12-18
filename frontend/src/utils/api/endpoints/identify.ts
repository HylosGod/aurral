import { apiFetch } from "../core.ts";

export type IdentifyLibraryMatch = {
  trackId: number;
  albumId: number | null;
  albumTitle: string | null;
  releaseGroupMbid: string | null;
  artistId: number | null;
  artistName: string | null;
  artistMbid: string | null;
};

export type IdentifyMatch = {
  score: number;
  recordingMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  library: IdentifyLibraryMatch | null;
};

/** Send a short recorded clip; the server fingerprints it with AcoustID. */
export async function identifyAudio(clip: Blob, signal?: AbortSignal): Promise<IdentifyMatch[]> {
  const form = new FormData();
  form.append("audio", clip, "clip.webm");
  const response = await apiFetch("/api/identify", { method: "POST", body: form, signal });
  const data = (await response.json().catch(() => null)) as {
    matches?: IdentifyMatch[];
    error?: unknown;
    message?: unknown;
  } | null;
  if (!response.ok) {
    const errorText = [data?.message, data?.error].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    throw new Error(errorText || `The server answered HTTP ${response.status}`);
  }
  return Array.isArray(data?.matches) ? data.matches : [];
}
