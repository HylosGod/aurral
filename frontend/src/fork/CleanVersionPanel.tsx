// Version type + clean-version stripping: settings, preview with confidence and
// reasons, approve that exact preview, apply, run log, revert, quarantine list.
// Files are never deleted; the optional file quarantine is off by default.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { DotLoader } from "../components/DotLoader";
import PillToggle from "../components/PillToggle";
import { Select } from "../components/Select";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsRow,
} from "../pages/Settings/SettingsLayout";
import {
  actionStatus,
  errorText,
  formatTime,
  listOf,
  logLines,
  numberOf,
  recordOf,
  stringsOf,
  summaryText,
  textOf,
} from "./forkUi.ts";
import { forkClient } from "./metadataProvidersClient.ts";
import { settingOf, useForkSettings, useSaveForkSetting } from "./useForkSettings.ts";

const cleanApi = forkClient["clean-versions"];
const CLEAN_KEY = ["fork", "clean-versions"] as const;

type VersionType = "explicitOnly" | "cleanOnly" | "both";
type Action = "removeFromPlaylists" | "hide" | "flag";

const VERSION_TYPES = [
  { value: "explicitOnly", label: "Explicit only" },
  { value: "cleanOnly", label: "Clean only" },
  { value: "both", label: "Both" },
] as const;
const ACTIONS = [
  { value: "removeFromPlaylists", label: "Remove from playlists" },
  { value: "hide", label: "Quarantine (hide and stop monitoring)" },
  { value: "flag", label: "Flag only" },
] as const;

const asVersionType = (value: unknown): VersionType =>
  value === "cleanOnly" || value === "both" ? value : "explicitOnly";
const asAction = (value: unknown): Action =>
  value === "hide" || value === "flag" ? value : "removeFromPlaylists";

type Candidate = {
  trackId: number;
  title: string;
  artist: string;
  confidence: string;
  reasons: string[];
  review: boolean;
  selected: boolean;
  unwanted: string;
};

const readCandidates = (value: unknown): Candidate[] =>
  listOf(value).map((entry) => {
    const raw = recordOf(entry);
    return {
      trackId: numberOf(raw.trackId),
      title: textOf(raw.title),
      artist: textOf(raw.artist),
      confidence: textOf(raw.confidence),
      reasons: stringsOf(raw.reasons),
      review: raw.review === true,
      selected: raw.selected === true,
      unwanted: textOf(raw.unwanted),
    };
  });

function VersionSettings() {
  const settings = useForkSettings();
  const saveVersion = useSaveForkSetting("versionType");
  const saveClean = useSaveForkSetting("cleanVersion");
  if (settings.isPending) return <DotLoader size="sm" />;
  if (settings.isError)
    return (
      <SettingsNote tone="error">
        {errorText(settings.error, "Couldn't load settings")}
      </SettingsNote>
    );
  const version = settingOf(settings.data, "versionType");
  const clean = settingOf(settings.data, "cleanVersion");
  const quarantine = recordOf(clean.fileQuarantine);
  const saveCleanPatch = (patch: Record<string, unknown>) =>
    saveClean.mutate({ ...clean, ...patch });
  return (
    <>
      <SettingsRow
        label="Version type"
        htmlFor="fork-version-type"
        help="Which copy of a song you keep: the original (explicit), the censored (clean) one, or both. With Both, the scanner below only flags; it never removes anything."
      >
        <Select<VersionType>
          id="fork-version-type"
          aria-label="Version type"
          value={asVersionType(version.global)}
          options={VERSION_TYPES}
          onChange={(global) => saveVersion.mutate({ ...version, global })}
        />
      </SettingsRow>
      <SettingsRow
        label="What happens to clean copies"
        htmlFor="fork-clean-action"
        help="What apply does to the clean copies you tick: remove them from playlists, hide/quarantine them, or just flag them. No file is deleted."
      >
        <Select<Action>
          id="fork-clean-action"
          aria-label="What happens to clean copies"
          value={asAction(clean.action)}
          options={ACTIONS}
          onChange={(action) => saveCleanPatch({ action })}
        />
      </SettingsRow>
      <SettingsRow
        label="Also pick medium-confidence matches"
        htmlFor="fork-clean-medium"
        help="High-confidence matches are always ticked. This adds less certain ones. Files literally titled “Clean” and clean-only releases are never auto-ticked."
      >
        <PillToggle
          id="fork-clean-medium"
          aria-label="Also pick medium-confidence matches"
          checked={clean.includeMedium === true}
          onChange={(event) => saveCleanPatch({ includeMedium: event.target.checked })}
        />
      </SettingsRow>
      <SettingsRow
        label="Pairing tolerance (seconds)"
        htmlFor="fork-clean-tolerance"
        help="When the scanner looks for the clean twin of a song, allow the two files' lengths to differ by up to this many seconds. Raise it for tracks whose intro/outro differs (e.g. radio edits). Default 4."
      >
        <SettingsCommitInput
          id="fork-clean-tolerance"
          type="number"
          min={0}
          max={30}
          value={String(numberOf(clean.durationToleranceSec, 4))}
          onCommit={(value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 30)
              saveCleanPatch({ durationToleranceSec: parsed });
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Read advisory tags from files"
        htmlFor="fork-clean-tags"
        help="Read the iTunes content-rating tag stored in each file (rtng / ITUNESADVISORY: 1 = explicit, 2 = clean). Read-only; nothing is written to the files."
      >
        <PillToggle
          id="fork-clean-tags"
          aria-label="Read advisory tags from files"
          checked={clean.readFileTags !== false}
          onChange={(event) => saveCleanPatch({ readFileTags: event.target.checked })}
        />
      </SettingsRow>
      <SettingsRow
        label="File quarantine folder"
        htmlFor="fork-clean-folder"
        help="Off by default. When on, “apply” moves clean copies into this folder instead of deleting them (same drive only). Revert moves them back."
      >
        <SettingsCommitInput
          id="fork-clean-folder"
          autoComplete="off"
          placeholder="/mnt/music/.clean-quarantine"
          value={textOf(quarantine.folder)}
          onCommit={(folder) => saveCleanPatch({ fileQuarantine: { ...quarantine, folder } })}
        />
        <PillToggle
          id="fork-clean-folder-on"
          aria-label="Allow moving files into the quarantine folder"
          checked={quarantine.enabled === true}
          onChange={(event) =>
            saveCleanPatch({ fileQuarantine: { ...quarantine, enabled: event.target.checked } })
          }
        />
      </SettingsRow>
    </>
  );
}

function CandidateList({
  candidates,
  onToggle,
}: {
  candidates: Candidate[];
  onToggle: (candidate: Candidate, selected: boolean) => void;
}) {
  if (!candidates.length) return <SettingsRow help="No clean or edited copies found." />;
  return (
    <SettingsRow stack label="Matches">
      <ul className="fork-lines fork-lines--checks">
        {candidates.map((candidate) => (
          <li key={String(candidate.trackId)}>
            <label>
              <input
                type="checkbox"
                checked={candidate.selected}
                onChange={(event) => onToggle(candidate, event.target.checked)}
              />
              <span>
                <strong>
                  {candidate.artist ? `${candidate.artist} — ` : ""}
                  {candidate.title}
                </strong>{" "}
                <span className={`fork-badge fork-badge--${candidate.confidence}`}>
                  {candidate.confidence}
                </span>
                {candidate.review ? <span className="fork-badge">review</span> : null}
                <span className="fork-lines__detail">{`${candidate.unwanted} copy · ${candidate.reasons.join("; ")}`}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}

const REPLACEMENT_LABELS: Record<string, string> = {
  pending: "replacement queued",
  searching: "searching for an explicit copy",
  replaced_twin: "replaced by the explicit copy already in your library",
  replaced_download: "explicit copy downloaded",
  failed: "no explicit copy found yet — will retry",
  blocked: "replacement blocked",
};

function replacementLabel(entry: Record<string, unknown>) {
  const status = textOf(entry.replacementStatus) || "pending";
  if (status === "replaced_twin" && numberOf(entry.replacementTrackId) > 0)
    return `replaced by explicit copy #${String(numberOf(entry.replacementTrackId))}`;
  return REPLACEMENT_LABELS[status] ?? status;
}

function QuarantineAndRuns({
  onRevert,
  onProcess,
  busy,
}: {
  onRevert: (runId: number) => void;
  onProcess: (trackIds: number[]) => void;
  busy: boolean;
}) {
  const state = useQuery({
    queryKey: CLEAN_KEY,
    queryFn: ({ signal }) => parseResponse(cleanApi.$get({}, { init: { signal } })),
  });
  if (state.isPending) return <DotLoader size="sm" />;
  if (state.isError)
    return (
      <SettingsNote tone="error">{errorText(state.error, "Couldn't load past runs")}</SettingsNote>
    );
  const runs = listOf(recordOf(state.data).runs)
    .map(recordOf)
    .filter((run) => run.status !== "previewed");
  const held = listOf(recordOf(state.data).quarantine).map(recordOf);
  return (
    <>
      {runs.map((run) => {
        const id = numberOf(run.id);
        return (
          <SettingsRow
            key={String(id)}
            label={`Run #${String(id)}: ${textOf(run.status)}`}
            help={[formatTime(run.appliedAt ?? run.createdAt), logLines(run.log).at(-1) ?? ""]
              .filter(Boolean)
              .join(" · ")}
          >
            {run.status === "applied" ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => onRevert(id)}
              >
                Revert
              </button>
            ) : null}
          </SettingsRow>
        );
      })}
      {held.length ? (
        <SettingsRow stack label={`Held back or flagged (${String(held.length)})`}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onProcess([])}
          >
            Replace flagged clean tracks now
          </button>
          <ul className="fork-lines">
            {held.map((entry) => {
              const trackId = numberOf(entry.trackId);
              const status = textOf(entry.replacementStatus) || "pending";
              const detail = textOf(entry.replacementDetail);
              const retryable =
                textOf(entry.mode) === "flag" &&
                (status === "failed" || status === "blocked" || status === "replaced_download");
              return (
                <li key={String(trackId)}>
                  {`${textOf(entry.mode)} · ${textOf(entry.confidence)} · ${replacementLabel(entry)} · ${textOf(entry.path) || `track ${String(trackId)}`}`}
                  {detail ? ` — ${detail}` : ""}
                  {retryable ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => onProcess([trackId])}
                      >
                        Retry replacement
                      </button>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </SettingsRow>
      ) : null}
    </>
  );
}

type Selection = { include: number[]; exclude: number[] };

export function CleanVersionPanel() {
  const queryClient = useQueryClient();
  const settings = useForkSettings();
  const clean = settingOf(settings.data, "cleanVersion");
  const [preview, setPreview] = useState<{
    runId: number;
    hash: string;
    summary: unknown;
    candidates: Candidate[];
  } | null>(null);
  const [picks, setPicks] = useState<Selection>({ include: [], exclude: [] });
  const [moveFiles, setMoveFiles] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const settled = () => queryClient.invalidateQueries({ queryKey: CLEAN_KEY });
  const runPreview = useMutation({
    mutationFn: (selection: Selection) =>
      parseResponse(
        cleanApi.preview.$post({
          json: {
            action: asAction(clean.action),
            includeMedium: clean.includeMedium === true,
            moveFiles,
            ...selection,
          },
        }),
      ),
    onSuccess: (data) => {
      const raw = recordOf(recordOf(data).preview);
      setPreview({
        runId: numberOf(raw.runId),
        hash: textOf(raw.hash),
        summary: raw.summary,
        candidates: readCandidates(raw.candidates),
      });
      setMessage(null);
    },
  });
  const apply = useMutation({
    mutationFn: (json: { runId: number; hash: string }) =>
      parseResponse(cleanApi.apply.$post({ json })),
    onSuccess: (data) => {
      const result = recordOf(recordOf(data).result);
      setPreview(null);
      const replacements = listOf(recordOf(result.replacements).outcomes).map(recordOf);
      const replaced = replacements.filter((entry) =>
        textOf(entry.action).startsWith("replaced"),
      ).length;
      const searching = replacements.filter(
        (entry) => textOf(entry.action) === "searching",
      ).length;
      const extra =
        replacements.length === 0
          ? ""
          : ` Replacements: ${String(replaced)} held back (explicit copy already in library), ${String(searching)} explicit searches started.`;
      setMessage(`${textOf(result.status)}. ${logLines(result.log).join(" ")}${extra}`);
    },
    onSettled: settled,
  });
  const revert = useMutation({
    mutationFn: (runId: number) =>
      parseResponse(cleanApi[":runId"].revert.$post({ param: { runId: String(runId) } })),
    onSuccess: (data) => {
      const result = recordOf(recordOf(data).result);
      setMessage(
        `Reverted: ${String(numberOf(result.restored))} rows and ${String(numberOf(result.filesRestored))} files restored.`,
      );
    },
    onSettled: settled,
  });
  const toggle = (candidate: Candidate, selected: boolean) => {
    const next = {
      include: picks.include
        .filter((id) => id !== candidate.trackId)
        .concat(selected ? [candidate.trackId] : []),
      exclude: picks.exclude
        .filter((id) => id !== candidate.trackId)
        .concat(selected ? [] : [candidate.trackId]),
    };
    setPicks(next);
    runPreview.mutate(next);
  };
  const processReplacements = useMutation({
    mutationFn: (trackIds: number[]) =>
      parseResponse(cleanApi["process-replacements"].$post({ json: { trackIds } })),
    onSuccess: (data) => {
      const result = recordOf(recordOf(data).result);
      const outcomes = listOf(result.outcomes).map(recordOf);
      const byAction = new Map<string, number>();
      for (const outcome of outcomes) {
        const action = textOf(outcome.action) || "updated";
        byAction.set(action, (byAction.get(action) ?? 0) + 1);
      }
      const summary = [...byAction.entries()]
        .map(([action, count]) => `${String(count)} ${action}`)
        .join(", ");
      setMessage(
        outcomes.length
          ? `Replacement pass: ${summary}.`
          : "Replacement pass: nothing to do (no flagged tracks waiting).",
      );
    },
    onSettled: settled,
  });
  const failure = runPreview.error ?? apply.error ?? revert.error ?? processReplacements.error;
  const busy =
    runPreview.isPending || apply.isPending || revert.isPending || processReplacements.isPending;
  const quarantineOn = recordOf(clean.fileQuarantine).enabled === true;
  return (
    <SettingsGroup
      title="Clean-version stripping"
      note="Finds clean, edited, censored and radio-edit copies using titles, Deezer/Spotify/MusicBrainz flags, Beets fields, file advisory tags and explicit/clean pairs. Changing a tick re-runs the preview; apply uses exactly the preview on screen. Flagged tracks start replacing themselves straight away: if the explicit copy is already in your library the clean copy is held back, otherwise an explicit-only download search runs in the background and only swaps the file once a verified explicit copy lands."
    >
      <VersionSettings />
      {quarantineOn ? (
        <SettingsRow
          label="Move files into the quarantine folder on apply"
          htmlFor="fork-clean-move"
        >
          <PillToggle
            id="fork-clean-move"
            aria-label="Move files on apply"
            checked={moveFiles}
            onChange={(event) => setMoveFiles(event.target.checked)}
          />
        </SettingsRow>
      ) : null}
      {preview ? (
        <>
          <SettingsRow
            label={`Preview #${String(preview.runId)}`}
            help={summaryText(preview.summary)}
          />
          <CandidateList candidates={preview.candidates} onToggle={toggle} />
        </>
      ) : null}
      <SettingsActions status={actionStatus(failure, message, "That didn't work")}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => runPreview.mutate(picks)}
        >
          {runPreview.isPending ? "Scanning…" : "Preview"}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!preview || busy}
          onClick={() => preview && apply.mutate({ runId: preview.runId, hash: preview.hash })}
        >
          {apply.isPending ? "Applying…" : "Approve and apply this preview"}
        </button>
      </SettingsActions>
      <QuarantineAndRuns
        onRevert={(runId) => revert.mutate(runId)}
        onProcess={(trackIds) => processReplacements.mutate(trackIds)}
        busy={busy}
      />
    </SettingsGroup>
  );
}
