import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useToast } from "../contexts/ToastContext";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { queryClient } from "../queryClient.ts";
import { identifyAudio, type IdentifyMatch } from "../utils/api/endpoints/identify.ts";
import { unifiedSearchQuery } from "../utils/api/endpoints/search.ts";
import {
  coreTrackTitle,
  normalizeVoiceText,
  searchCandidates,
} from "../utils/voiceQuery.ts";
import { DotLoader } from "./DotLoader";
import { Mic } from "./icons";
import { ModalBackdrop } from "./ModalBackdrop";
import TooltipButton from "./TooltipButton";

const MAX_SECONDS = 30;
const FIRST_ATTEMPT_SECONDS = 5;
const ATTEMPT_EVERY_SECONDS = 5;

type Phase = "idle" | "listening" | "matching" | "error";

const titleMatches = (candidate: string, title: string) => {
  const left = normalizeVoiceText(candidate);
  const right = normalizeVoiceText(title);
  return Boolean(left && right && (left.includes(right) || right.includes(left)));
};

const fetchUnified = (query: string) => queryClient.fetchQuery(unifiedSearchQuery(query, 5));
type UnifiedResults = Awaited<ReturnType<typeof fetchUnified>>;

const sameSong = (candidateTitle: string, candidateArtist: string, title: string, artist: string) =>
  titleMatches(candidateTitle, title) && (!artist || titleMatches(candidateArtist, artist));

const trackFound = (results: UnifiedResults, title: string, artist: string) => {
  const top = results.top;
  const topMatch =
    (top?.type === "track" || top?.type === "album") &&
    sameSong(top.title, top.artistName, title, artist);
  return (
    Boolean(topMatch) ||
    results.tracks.some((track) => sameSong(track.title, track.artistName, title, artist)) ||
    results.albums.some((album) => sameSong(album.title, album.artistName, title, artist))
  );
};

const artistFound = (results: UnifiedResults, artist: string) =>
  results.artists.some((candidate) => titleMatches(candidate.name, artist)) ||
  (results.top?.type === "artist" && titleMatches(results.top.name, artist));

const candidateFound = (
  results: UnifiedResults,
  candidate: ReturnType<typeof searchCandidates>[number],
  title: string,
  artist: string,
) =>
  candidate.artist
    ? artistFound(results, candidate.artist)
    : trackFound(results, title, artist);

/** Pick the first candidate query whose results actually contain the song or artist. */
async function searchQueryFor(match: IdentifyMatch) {
  const title = coreTrackTitle(match.title);
  const candidates = searchCandidates({
    title: match.title,
    artistName: match.artistName,
    libraryArtistName: match.library?.artistName,
  });
  for (const candidate of candidates) {
    try {
      if (
        candidateFound(await fetchUnified(candidate.query), candidate, title, match.artistName)
      ) {
        return candidate.query;
      }
    } catch {}
  }
  return candidates[0]?.query ?? title;
}

export function ShazamIdentifyButton() {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const navigate = useNavigate();
  const { showInfo } = useToast();

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const nextAttemptAtRef = useRef(FIRST_ATTEMPT_SECONDS);
  const inFlightRef = useRef(false);
  const stoppedRef = useRef(false);
  const foundRef = useRef(false);
  const finalQueuedRef = useRef(false);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const sendAttemptRef = useRef<(final: boolean, generation: number) => void>(() => {});

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopRecording = useCallback(() => {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
  }, []);

  const handleFound = useCallback(
    (found: IdentifyMatch[]) => {
      const [match] = found;
      if (!match) return;
      foundRef.current = true;
      stopRecording();
      setOpen(false);
      setPhase("idle");
      showInfo(
        `Identified: ${match.title}${match.artistName ? ` - ${match.artistName}` : ""}`,
      );
      // Open the normal search results instead of deciding for the person:
      // they get top results, the album, and the library check, exactly like
      // a manual search. Try the lead artist first, then the full credit
      // (bands like Earth, Wind & Fire are one artist), then the title.
      const openResults = (query: string) =>
        navigate(`/search?q=${encodeURIComponent(query)}`, {
          state: { recognized: match, query },
        });
      void searchQueryFor(match)
        .then(openResults)
        .catch(() => openResults(match.title));
    },
    [navigate, showInfo, stopRecording],
  );

  const handleFailure = useCallback(
    (failure: unknown, final: boolean, controller: AbortController, generation: number) => {
      if (controller.signal.aborted || generation !== generationRef.current) return;
      if (!final && !stoppedRef.current) {
        setPhase("listening");
        return;
      }
      setError(failure instanceof Error ? failure.message : "Could not identify the song");
      setPhase("error");
    },
    [],
  );

  const finishAttempt = useCallback((generation: number) => {
    inFlightRef.current = false;
    abortRef.current = null;
    if (!finalQueuedRef.current || foundRef.current) return;
    finalQueuedRef.current = false;
    sendAttemptRef.current(true, generation);
  }, []);

  const beginAttempt = useCallback((generation: number) => {
    if (foundRef.current || generation !== generationRef.current) return null;
    if (chunksRef.current.length === 0) return null;
    inFlightRef.current = true;
    setPhase("matching");
    const controller = new AbortController();
    abortRef.current = controller;
    return {
      controller,
      generation,
      clip: new Blob(chunksRef.current, {
        type: recorderRef.current?.mimeType || "audio/webm",
      }),
    };
  }, []);

  const sendAttempt = useCallback(
    async (final: boolean, generation: number) => {
      if (inFlightRef.current) {
        if (final) finalQueuedRef.current = true;
        return;
      }
      const attempt = beginAttempt(generation);
      if (!attempt) return;
      try {
        const found = await identifyAudio(attempt.clip, attempt.controller.signal);
        if (attempt.generation !== generationRef.current) return;
        if (found.length > 0) {
          handleFound(found);
          return;
        }
        setPhase(stoppedRef.current ? "matching" : "listening");
      } catch (failure) {
        handleFailure(failure, final, attempt.controller, attempt.generation);
      } finally {
        finishAttempt(attempt.generation);
      }
    },
    [beginAttempt, finishAttempt, handleFailure, handleFound],
  );

  useEffect(() => {
    sendAttemptRef.current = (final, generation) => {
      void sendAttempt(final, generation);
    };
  }, [sendAttempt]);

  const attempt = useCallback(() => {
    const elapsed = (Date.now() - startedAtRef.current) / 1000;
    if (elapsed < nextAttemptAtRef.current) return;
    nextAttemptAtRef.current = elapsed + ATTEMPT_EVERY_SECONDS;
    void sendAttempt(false, generationRef.current);
  }, [sendAttempt]);

  const start = useCallback(async () => {
    const generation = ++generationRef.current;
    abortRef.current?.abort();
    clearTimer();
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
    stoppedRef.current = false;
    foundRef.current = false;
    finalQueuedRef.current = false;
    inFlightRef.current = false;
    nextAttemptAtRef.current = FIRST_ATTEMPT_SECONDS;
    setError(null);
    setPhase("listening");

    if (typeof MediaRecorder === "undefined") {
      setError("This device cannot record audio");
      setPhase("error");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      if (generation !== generationRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        if (generation !== generationRef.current) return;
        stoppedRef.current = true;
        clearTimer();
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        if (!foundRef.current) void sendAttempt(true, generation);
      };
      recorder.start(1000);
      startedAtRef.current = Date.now();
      timerRef.current = setInterval(() => {
        const elapsed = (Date.now() - startedAtRef.current) / 1000;
        if (elapsed >= MAX_SECONDS) stopRecording();
        else attempt();
      }, 500);
    } catch {
      if (generation !== generationRef.current) return;
      setError("Microphone access was refused");
      setPhase("error");
    }
  }, [attempt, clearTimer, sendAttempt, stopRecording]);

  const openDialog = useCallback(() => {
    setOpen(true);
    void start();
  }, [start]);

  function close() {
    generationRef.current += 1;
    abortRef.current?.abort();
    clearTimer();
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setOpen(false);
    setPhase("idle");
  }

  const { dialogRef, handleBackdropClick } = useModalDialog({ open, onClose: close });

  useEffect(
    () => () => {
      generationRef.current += 1;
      abortRef.current?.abort();
      clearTimer();
      if (recorderRef.current?.state === "recording") recorderRef.current.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
    },
    [clearTimer],
  );

  return (
    <>
      <TooltipButton
        className="app-header-link app-header-identify"
        label="Identify music"
        onClick={openDialog}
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
            {phase === "listening" || phase === "matching" ? (
              <p className="artist-modal__subcopy">
                {phase === "matching" ? (
                  <>
                    <DotLoader size="sm" label={null} /> Checking…
                  </>
                ) : (
                  <>Listening… Hold the device near the music.</>
                )}
              </p>
            ) : null}
            {phase === "error" ? (
              <p className="artist-modal__error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="artist-modal__actions">
              <button type="button" className="btn btn-secondary" onClick={close}>
                Close
              </button>
              {phase === "listening" ? (
                <button type="button" className="btn btn-primary" onClick={stopRecording}>
                  Stop and identify
                </button>
              ) : null}
              {phase === "error" ? (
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
