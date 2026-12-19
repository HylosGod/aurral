import { useCallback, useEffect, useState } from "react";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { getLibraryPage } from "../utils/api/endpoints/library.ts";
import { searchLibrary } from "../utils/api/endpoints/search.ts";
import { buildAuthenticatedApiUrl } from "../utils/api/core.ts";
import { firstAvailableFile, type LibraryTrack } from "../utils/libraryPageData.ts";
import { streamQualityParams } from "../utils/streamQuality.ts";
import {
  albumQueryParts,
  matchesAlbum,
  scoreVoiceTrack,
  voiceQueryVariants,
} from "../utils/voiceQuery.ts";

declare global {
  interface Window {
    AurralVoice?: { start: () => void };
    __aurralVoiceResult?: (text: string) => void;
    __aurralVoiceError?: (message: string) => void;
  }
}

type VoiceAlbum = Awaited<ReturnType<typeof searchLibrary>>["albums"][number];

const firstText = (...values: (string | null | undefined)[]) =>
  values.find((value) => Boolean(value)) ?? "";

const firstValue = <T,>(...values: (T | null | undefined)[]): T | null =>
  values.find((value): value is T => value != null) ?? null;

const positiveNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const albumTrackStreamUrl = (
  file: NonNullable<ReturnType<typeof firstAvailableFile>>,
  albumId: string,
  trackId: string | number,
) => {
  if (file.previewUrl) return file.previewUrl;
  return buildAuthenticatedApiUrl(
    `/library/stream/${encodeURIComponent(albumId)}/${encodeURIComponent(trackId)}`,
    streamQualityParams(),
  );
};

const toPlayableAlbumTrack = (track: LibraryTrack, album: VoiceAlbum, albumId: string) => {
  // File rows carry the numeric album id; the search result carries it as a
  // string, and firstAvailableFile compares strictly.
  const numericAlbumId = Number(albumId);
  const file = firstAvailableFile(
    track,
    Number.isSafeInteger(numericAlbumId) ? numericAlbumId : albumId,
  );
  if (!file) return null;
  return {
    id: track.id,
    title: track.title,
    artist: firstText(track.artistName, album.artistName),
    album: album.title,
    artwork: firstText(track.artworkUrl, album.coverUrl),
    artworkSource: track.artworkUrl ? "track" : "album",
    src: albumTrackStreamUrl(file, albumId, track.id),
    streamFormat: firstValue(file.format),
    quality: firstValue(file.quality),
    libraryTrackId: track.id,
    libraryAlbumId: albumId,
    trackMbid: firstValue(track.mbid),
    albumMbid: null,
    artistMbid: firstValue(album.artistMbid),
    durationMs: positiveNumber(file.durationMs),
    recordHistory: true,
  };
};

const albumTracks = async (albumId: string) => {
  const tracks: LibraryTrack[] = [];
  for (let page = 1; ; page += 1) {
    const result = await getLibraryPage({
      kind: "tracks",
      albumId,
      page,
      pageSize: 100,
      availableOnly: false,
      sort: "album",
      direction: "asc",
    });
    tracks.push(...result.tracks);
    if (!result.hasMore || result.tracks.length === 0) break;
  }
  return tracks;
};

/**
 * Voice search for the Android shell. The native side runs the platform speech
 * recognizer and calls __aurralVoiceResult with the transcript. A named album
 * plays from its first track in track order; otherwise the transcript is played
 * through the normal library queue, falling back to the search box.
 */
export function useVoiceSearch(onNoMatch: (text: string) => void) {
  const { playQueue, setShuffleEnabled, startLibraryQueue } = useAudioQueueActions();
  const { showError, showInfo } = useToast();
  const [listening, setListening] = useState(false);
  const available = typeof window !== "undefined" && window.AurralVoice !== undefined;

  const playNamedAlbum = useCallback(
    async (raw: string) => {
      for (const variant of voiceQueryVariants(raw)) {
        const parts = albumQueryParts(variant);
        if (!parts.title) continue;
        const query = [parts.title, parts.artist].filter(Boolean).join(" ");
        const results = await searchLibrary(query, { limit: 8 });
        const album = results.albums.find((candidate) => matchesAlbum(candidate, parts));
        const albumId = album?.libraryId;
        if (!album || !albumId) continue;
        const playable = (await albumTracks(albumId))
          .map((track) => toPlayableAlbumTrack(track, album, albumId))
          .filter((track) => track !== null);
        // An exact album title wins even for a single: its one track is the
        // song the person named, and it is still played in album order.
        if (playable.length === 0) continue;
        // An explicitly named album plays from track one in order, even if
        // shuffle was left on from a previous queue.
        setShuffleEnabled(false);
        const started = playQueue(playable, {
          source: {
            type: "voice-search",
            id: `album:${album.libraryId}`,
            label: `Album: ${album.title}`,
          },
        });
        if (started) return true;
      }
      return false;
    },
    [playQueue, setShuffleEnabled],
  );

  const pickTrackQuery = useCallback(async (raw: string) => {
    let best: { query: string; points: number; exact: number } | null = null;
    for (const query of voiceQueryVariants(raw)) {
      const results = await searchLibrary(query, { limit: 8 });
      const scored = results.tracks.map((track) => scoreVoiceTrack(track, query));
      const points = Math.max(0, ...scored.map((entry) => entry.points));
      const exact = scored.filter((entry) => entry.exact).length;
      if (!best || points > best.points || (points === best.points && exact > best.exact)) {
        best = { query, points, exact };
      }
    }
    return best && best.points > 0 ? best.query : null;
  }, []);

  const handleResult = useCallback(
    async (raw: string) => {
      setListening(false);
      const text = String(raw).trim();
      if (!text) return;
      showInfo(`Heard: ${text}`);
      try {
        if (await playNamedAlbum(text)) return;
      } catch {}
      try {
        const query = await pickTrackQuery(text);
        if (query && (await startLibraryQueue({ query }, { label: `Voice search: ${query}` }))) {
          return;
        }
      } catch {}
      onNoMatch(text);
    },
    [onNoMatch, pickTrackQuery, playNamedAlbum, showInfo, startLibraryQueue],
  );

  useEffect(() => {
    if (!available) return;
    window.__aurralVoiceResult = (text) => {
      void handleResult(text);
    };
    window.__aurralVoiceError = (message) => {
      setListening(false);
      showError(message);
    };
    return () => {
      delete window.__aurralVoiceResult;
      delete window.__aurralVoiceError;
    };
  }, [available, handleResult, showError]);

  const start = useCallback(() => {
    if (!window.AurralVoice) return;
    setListening(true);
    window.AurralVoice.start();
  }, []);

  return { available, listening, start };
}
