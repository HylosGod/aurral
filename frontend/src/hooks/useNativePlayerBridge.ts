// Bridge for the native shells (Android today, iOS later): the shell polls
// window.__aurralNativePlayer.getState() for the now-playing line and drives
// the player with toggle/next/previous/seek/like. Nothing here is web-specific:
// it is a no-op in a normal browser.

import { useEffect, useRef } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";

export type NativePlayerState = {
  title: string;
  artist: string;
  album: string;
  artwork: string;
  playing: boolean;
  liked: boolean;
  canNext: boolean;
  canPrevious: boolean;
  positionMs: number;
  durationMs: number;
};

type NativePlayerBridge = {
  getState(): NativePlayerState;
  toggle(): void;
  next(): void;
  previous(): void;
  seek(seconds: number): void;
  toggleLike(): void;
};

type FavoriteControls = {
  active?: boolean;
  pending?: boolean;
  toggle?: () => void;
};

declare global {
  interface Window {
    __aurralNativePlayer?: NativePlayerBridge;
  }
}

export function useNativePlayerBridge({ favorite }: { favorite?: FavoriteControls } = {}) {
  const audio = useAudioQueue();
  const latest = useRef(audio);
  latest.current = audio;
  const latestFavorite = useRef(favorite);
  latestFavorite.current = favorite;

  useEffect(() => {
    const absolute = (url: string) => {
      if (!url) return "";
      try {
        return new URL(url, window.location.origin).href;
      } catch {
        return url;
      }
    };
    const readState = (): NativePlayerState => {
      const current = latest.current;
      const track = current.currentTrack;
      return {
        title: track?.title ?? "",
        artist: track?.artist ?? "",
        album: track?.album ?? "",
        artwork: absolute(String(track?.artwork ?? "")),
        playing: Boolean(current.isPlaying || current.isStarting),
        liked: Boolean(latestFavorite.current?.active),
        canNext: true,
        canPrevious: true,
        positionMs: Math.round((current.getPosition() || 0) * 1000),
        durationMs: Math.round((current.duration || 0) * 1000),
      };
    };
    const bridge: NativePlayerBridge = {
      getState: () => readState(),
      toggle: () => latest.current.togglePlayPause(),
      next: () => latest.current.playNext(),
      previous: () => latest.current.playPrevious(),
      seek: (seconds) => latest.current.seek(seconds),
      toggleLike: () => latestFavorite.current?.toggle?.(),
    };
    window.__aurralNativePlayer = bridge;
    return () => {
      if (window.__aurralNativePlayer === bridge) delete window.__aurralNativePlayer;
    };
  }, []);
}
