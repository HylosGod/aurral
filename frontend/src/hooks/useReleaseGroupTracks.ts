import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "../queryClient.ts";
import { getReleaseGroupTracks, type ReleaseGroupTrack } from "../utils/api/endpoints/artists.ts";
import { apiFetch } from "../utils/api/core.ts";

const NO_TRACKS: ReleaseGroupTrack[] = [];

type PreviewMap = Record<string, { preview_url?: string; previewProvider?: string; previewTrackId?: string }>;

async function getReleaseGroupPreviews(mbid: string, signal?: AbortSignal): Promise<PreviewMap> {
  const res = await apiFetch(`/api/artists/release-group/${encodeURIComponent(mbid)}/previews`, { signal });
  if (!res.ok) return {};
  const data = await res.json().catch(() => ({} as any));
  return (data && typeof data === "object" && (data as any).previews && typeof (data as any).previews === "object")
    ? ((data as any).previews as PreviewMap)
    : {};
}

export function useReleaseGroupTracks(
  releaseGroupMbid: string | null | undefined,
  hints: { artistMbid?: string; deezerAlbumId?: string; release?: string } = {},
) {
  const mbid = releaseGroupMbid || null;
  const tracksQuery = useQuery({
    queryKey: queryKeys.releaseGroupTracks(mbid, hints.release),
    queryFn: ({ signal }) => getReleaseGroupTracks(mbid ?? "", { release: hints.release, signal }),
    enabled: Boolean(mbid),
    staleTime: 5 * 60 * 1000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === mbid ? previous : undefined,
  });
  const previewsQuery = useQuery({
    queryKey: ["release-group-previews", mbid, hints.release || null] as const,
    queryFn: ({ signal }) => getReleaseGroupPreviews(mbid ?? "", signal),
    enabled: Boolean(mbid) && (tracksQuery.data ?? []).some((t: any) => !t?.preview_url),
    staleTime: 5 * 60 * 1000,
  });
  const tracks = useMemo(() => {
    const base = (tracksQuery.data ?? NO_TRACKS) as ReleaseGroupTrack[];
    const previews = previewsQuery.data || {};
    if (!previews || Object.keys(previews).length === 0) return base;
    return base.map((t: any) => {
      if (t?.preview_url) return t;
      const key = String(t?.id || t?.mbid || t?.recordingMbid || "");
      const byKey = previews[key];
      if (byKey?.preview_url) return { ...t, preview_url: byKey.preview_url, previewProvider: byKey.previewProvider, previewTrackId: byKey.previewTrackId };
      // fallback: match by track position among numeric-keyed previews not possible here; leave as-is
      return t;
    });
  }, [tracksQuery.data, previewsQuery.data]);
  return {
    tracks,
    isPending: Boolean(mbid) && tracksQuery.isPending,
    isPlaceholderData: tracksQuery.isPlaceholderData,
    error: tracksQuery.error,
  };
}
