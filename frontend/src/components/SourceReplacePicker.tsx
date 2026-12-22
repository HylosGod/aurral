// "Replace from source…" submenu content: pick one download source and
// Aurral searches only that source for a new copy of the track. The current
// file is swapped only after a verified download lands. One-time action —
// no lasting per-track rule is stored.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DotLoader } from "./DotLoader";
import { Download } from "./icons";
import PillToggle from "./PillToggle";
import { useToast } from "../contexts/ToastContext.tsx";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import {
  getDownloadSources,
  replaceLibraryTrackFromSource,
} from "../utils/api/endpoints/library.ts";
import { listOf, recordOf, textOf } from "../fork/forkUi.ts";

const CLEAN_TITLE = /\b(?:clean|edited|censored|radio\s+(?:edit|version|mix))\b/i;

export function SourceReplacePickerContent({
  trackId,
  albumId = null,
  trackTitle = "",
  onClose,
}: {
  trackId: string | number;
  albumId?: string | number | null;
  trackTitle?: string;
  onClose: () => void;
}) {
  const { addToast } = useToast();
  const [explicitOnly, setExplicitOnly] = useState(() => CLEAN_TITLE.test(trackTitle));
  const [busySource, setBusySource] = useState<string | null>(null);
  const sourcesQuery = useQuery({
    queryKey: ["fork", "download-sources"],
    queryFn: ({ signal }) => getDownloadSources(signal),
    staleTime: 60_000,
  });
  const sources = listOf(recordOf(sourcesQuery.data).sources)
    .map(recordOf)
    .flatMap((entry) => {
      const id = textOf(entry.id);
      return id ? [{ id, label: textOf(entry.label) || id }] : [];
    });

  const run = (sourceId: string, label: string) => {
    if (busySource) return;
    setBusySource(sourceId);
    replaceLibraryTrackFromSource(trackId, { albumId, source: sourceId, requireExplicit: explicitOnly })
      .then(() => {
        addToast(
          {
            message: explicitOnly
              ? `Searching ${label} for an explicit copy — the current file is replaced only if a verified copy lands`
              : `Searching ${label} for a replacement copy — the current file is replaced only if a verified copy lands`,
          },
          "success",
        );
        onClose();
      })
      .catch((error) => {
        addToast(
          { message: getApiErrorMessage(error, `Failed to queue a replacement search on ${label}`) },
          "error",
        );
      })
      .finally(() => setBusySource(null));
  };

  if (sourcesQuery.isPending)
    return (
      <div className="artist-menu-item">
        <DotLoader size="sm" label={null} />
        Loading sources
      </div>
    );
  if (sourcesQuery.isError)
    return (
      <div className="artist-menu-item artist-error-text">
        {getApiErrorMessage(sourcesQuery.error, "Could not load download sources")}
      </div>
    );

  return (
    <>
      <div className="artist-menu-item">
        <span className="artist-track-title">Explicit copy only</span>
        <PillToggle
          id="fork-source-replace-explicit"
          aria-label="Explicit copy only"
          checked={explicitOnly}
          onChange={(event) => setExplicitOnly(event.target.checked)}
        />
      </div>
      {sources.length > 0 ? (
        <div className="artist-playlist-menu__scroll">
          {sources.map((source) => (
            <button
              key={source.id}
              type="button"
              className="artist-menu-item"
              disabled={busySource != null}
              onClick={() => run(source.id, source.label)}
            >
              {busySource === source.id ? (
                <DotLoader size="sm" label={null} />
              ) : (
                <Download className="artist-icon-sm" />
              )}
              <span className="artist-track-title">{source.label}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="artist-menu-item">No download sources configured</div>
      )}
    </>
  );
}
