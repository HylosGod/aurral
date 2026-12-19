// Listen-and-identify: records up to 45 seconds from the microphone, sends the
// clip to the server (AcoustID fingerprinting) and lists the matches, linking
// straight into the library copy when the song is owned.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { identifyAudio, type IdentifyMatch } from "../utils/api/endpoints/identify.ts";
import { DotLoader } from "./DotLoader";
import { Mic } from "./icons";
import { ModalBackdrop } from "./ModalBackdrop";
import RouteLink from "./RouteLink";
import TooltipButton from "./TooltipButton";

const MAX_SECONDS = 45;
type Phase = "listening" | "identifying" | "done" | "error";

function matchLinks(match: IdentifyMatch) {
  const album = match.library;
  if (!album?.releaseGroupMbid) return null;
  const artistRef = album.artistMbid || album.artistId;
  return (
    <RouteLink
      to={`/artist/${encodeURIComponent(String(artistRef))}/release-group/${encodeURIComponent(album.releaseGroupMbid)}`}
    >
      {album.albumTitle || "Open album"}
    </RouteLink>
  );
}

export function IdentifyButton() {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("listening");
  const [matches, setMatches] = useState<IdentifyMatch[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(MAX_SECONDS);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const titleId = useId();

  const cleanup = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    recorderRef.current?.stream.getTracks().forEach((track) => track.stop());
    recorderRef.current = null;
  }, []);

  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose: () => close(),
    closeDisabled: phase === "identifying",
  });

  const submit = useCallback(async (blob: Blob) => {
    setPhase("identifying");
    try {
      const found = await identifyAudio(blob);
      setMatches(found);
      setPhase("done");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setPhase("error");
    }
  }, []);

  const start = useCallback(async () => {
    cleanup();
    setError(null);
    setMatches([]);
    setPhase("listening");
    setSecondsLeft(MAX_SECONDS);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        cleanup();
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        if (blob.size) void submit(blob);
        else {
          setError("Nothing was recorded");
          setPhase("error");
        }
      };
      recorder.start();
      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        const left = MAX_SECONDS - Math.floor((Date.now() - startedAt) / 1000);
        setSecondsLeft(Math.max(0, left));
        if (left <= 0) {
          if (timerRef.current) clearInterval(timerRef.current);
          timerRef.current = null;
          if (recorder.state === "recording") recorder.stop();
        }
      }, 250);
    } catch {
      setError("Microphone access was refused");
      setPhase("error");
    }
  }, [cleanup, submit]);

  function close() {
    if (phase === "identifying") return;
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    cleanup();
    setOpen(false);
  }

  useEffect(() => () => cleanup(), [cleanup]);

  return (
    <>
      <TooltipButton
        className="app-header-link app-header-identify"
        label="Identify music"
        onClick={() => {
          setOpen(true);
          void start();
        }}
      >
        <Mic aria-hidden="true" />
      </TooltipButton>
      {open ? (
        <ModalBackdrop onClick={handleBackdropClick}>
          <div
            ref={dialogRef}
            className="artist-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabIndex={-1}
          >
            <h3 id={titleId} className="artist-modal__title">
              Identify music
            </h3>
            {phase === "listening" ? (
              <p className="artist-modal__subcopy">
                Listening… {secondsLeft}s left. Hold the device near the music.
              </p>
            ) : null}
            {phase === "identifying" ? (
              <p className="artist-modal__subcopy">
                <DotLoader size="sm" label={null} /> Identifying…
              </p>
            ) : null}
            {phase === "error" ? (
              <p className="artist-modal__error" role="alert">
                {error}
              </p>
            ) : null}
            {phase === "done"
              ? matches.length
                ? matches.map((match, index) => (
                    <p key={`${match.recordingMbid ?? match.title}-${index}`} className="artist-modal__subcopy">
                      <strong>{match.title || "Unknown title"}</strong>
                      {match.artistName ? ` · ${match.artistName}` : ""}
                      {match.library ? " · " : ""}
                      {matchLinks(match) ?? (match.albumTitle ? ` · ${match.albumTitle}` : null)}
                    </p>
                  ))
                : <p className="artist-modal__subcopy">No match. Try again closer to the music.</p>
              : null}
            <div className="artist-modal__actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={close}
                disabled={phase === "identifying"}
              >
                Close
              </button>
              {phase === "listening" ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
                  }}
                >
                  Stop and identify
                </button>
              ) : phase !== "identifying" ? (
                <button type="button" className="btn btn-primary" onClick={() => void start()}>
                  Listen again
                </button>
              ) : null}
            </div>
          </div>
        </ModalBackdrop>
      ) : null}
    </>
  );
}
