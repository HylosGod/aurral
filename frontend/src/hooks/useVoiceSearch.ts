import { useCallback, useEffect, useState } from "react";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { voiceQueryVariants } from "../utils/voiceQuery.ts";

declare global {
  interface Window {
    AurralVoice?: { start: () => void };
    __aurralVoiceResult?: (text: string) => void;
    __aurralVoiceError?: (message: string) => void;
  }
}

/**
 * Voice search for the Android shell. The native side runs the platform speech
 * recognizer and calls __aurralVoiceResult with the transcript. The transcript
 * is then played through the normal library queue, falling back to the search
 * box when nothing matches.
 */
export function useVoiceSearch(onNoMatch: (text: string) => void) {
  const { startLibraryQueue } = useAudioQueueActions();
  const { showError, showInfo } = useToast();
  const [listening, setListening] = useState(false);
  const available = typeof window !== "undefined" && window.AurralVoice !== undefined;

  const handleResult = useCallback(
    async (raw: string) => {
      setListening(false);
      const text = String(raw).trim();
      if (!text) return;
      showInfo(`Heard: ${text}`);
      for (const query of voiceQueryVariants(text)) {
        try {
          if (await startLibraryQueue({ query }, { label: `Voice search: ${query}` })) return;
        } catch {}
      }
      onNoMatch(text);
    },
    [onNoMatch, showInfo, startLibraryQueue],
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
