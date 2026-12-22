import { useEffect, useMemo, useState } from "react";
import { desktop } from "./desktop.ts";

type EmbedOptions = { autoplay?: boolean };

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LOOPBACK_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d+$/;

const videoId = (embedUrl: string) => {
  try {
    return new URL(embedUrl).pathname.split("/").filter(Boolean).pop() ?? "";
  } catch {
    return "";
  }
};

const withPlayerParams = (url: URL, { autoplay = true }: EmbedOptions) => {
  url.searchParams.set("rel", "0");
  url.searchParams.set("playsinline", "1");
  if (autoplay) url.searchParams.set("autoplay", "1");
  return url.toString();
};

/** The YouTube embed URL used by a normal browser page. */
export function directYoutubeEmbedSrc(embedUrl: string, options: EmbedOptions = {}) {
  try {
    return withPlayerParams(new URL(embedUrl), options);
  } catch {
    return embedUrl;
  }
}

/** The loopback wrapper URL used by the desktop shell on its custom app:// origin. */
export function wrappedYoutubeEmbedSrc(
  embedUrl: string,
  hostOrigin: string,
  options: EmbedOptions = {},
) {
  const id = videoId(embedUrl);
  if (!LOOPBACK_ORIGIN_RE.test(hostOrigin) || !YOUTUBE_ID_RE.test(id)) {
    return directYoutubeEmbedSrc(embedUrl, options);
  }
  const wrapper = new URL(`/youtube/${id}`, hostOrigin);
  if (options.autoplay !== false) wrapper.searchParams.set("autoplay", "1");
  wrapper.searchParams.set("rel", "0");
  return wrapper.toString();
}

const hasHttpOrigin = () =>
  typeof window !== "undefined" &&
  (window.location.protocol === "http:" || window.location.protocol === "https:");

/**
 * YouTube refuses to play from the desktop shell's custom scheme (error 153).
 * On the desktop the shell exposes a loopback http host for a tiny wrapper
 * page, so the player sees a real origin. Everywhere else the embed is direct.
 */
export function useYoutubeEmbedSrc(embedUrl: string, options: EmbedOptions = {}) {
  const autoplay = options.autoplay !== false;
  const direct = useMemo(
    () => directYoutubeEmbedSrc(embedUrl, { autoplay }),
    [embedUrl, autoplay],
  );
  const needsWrapper = Boolean(embedUrl) && desktop !== null && !hasHttpOrigin();
  const [hostOrigin, setHostOrigin] = useState<string | null>(null);

  useEffect(() => {
    if (!needsWrapper || !desktop) return;
    let live = true;
    desktop
      .invoke("youtube:embed-origin")
      .then((origin) => {
        if (live && LOOPBACK_ORIGIN_RE.test(origin)) setHostOrigin(origin);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [needsWrapper]);

  if (!needsWrapper) return direct;
  return hostOrigin ? wrappedYoutubeEmbedSrc(embedUrl, hostOrigin, { autoplay }) : null;
}
