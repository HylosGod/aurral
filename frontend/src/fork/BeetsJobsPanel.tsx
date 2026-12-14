// Beets jobs: which cleanup/enrichment steps Aurral's Beets runs use, then
// preview a job (read-only `beet ls` or a --pretend dry run), approve that
// exact preview, and read the run log. Runs use an overlay config in Aurral's
// data folder; your own Beets config is never edited.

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
  numberOf,
  recordOf,
  stringsOf,
  textOf,
} from "./forkUi.ts";
import type { BeetsJobKind } from "../../../backend/fork/beets/jobs.ts";
import { forkClient } from "./metadataProvidersClient.ts";
import { settingOf, useForkSettings, useSaveForkSetting } from "./useForkSettings.ts";

const jobsApi = forkClient.beets.jobs;
const JOBS_KEY = ["fork", "beets", "jobs"] as const;
const STEP_HELP: Record<string, string> = {
  replaygain: "Loudness tags",
  zero: "Blank chosen fields (e.g. comments)",
  scrub: "Strip extra tags",
  ftintitle: "Move “feat.” artists into the title",
  fetchart: "Fetch cover art",
  embedart: "Embed cover art",
  lyrics: "Fetch lyrics",
  lastgenre: "Genres from Last.fm",
  chroma: "Identify by audio fingerprint",
};

/** "fields=comments lyrics, auto=yes" -> { fields: "comments lyrics", auto: "yes" } */
function parseOptions(text: string) {
  return Object.fromEntries(
    text.split(",").flatMap((pair) => {
      const [key, ...rest] = pair.split("=");
      const name = key?.trim() ?? "";
      return name ? [[name, rest.join("=").trim()]] : [];
    }),
  );
}
const optionsText = (value: unknown) =>
  Object.entries(recordOf(value))
    .map(([key, inner]) => `${key}=${String(inner)}`)
    .join(", ");

function StepSettings({ stepPlugins }: { stepPlugins: string[] }) {
  const settings = useForkSettings();
  const save = useSaveForkSetting("beetsJobs");
  if (settings.isPending) return <DotLoader size="sm" />;
  const jobs = settingOf(settings.data, "beetsJobs");
  const enabled = stringsOf(jobs.enabledSteps);
  const stepOptions = recordOf(jobs.stepOptions);
  const steps = stepPlugins.filter((plugin) => plugin in STEP_HELP);
  const setStep = (step: string, on: boolean) =>
    save.mutate({
      ...jobs,
      enabledSteps: on ? [...enabled, step] : enabled.filter((name) => name !== step),
    });
  return (
    <>
      {steps.map((step) => (
        <SettingsRow
          key={step}
          label={`Step: ${step}`}
          htmlFor={`fork-step-${step}`}
          help={STEP_HELP[step]}
        >
          {enabled.includes(step) ? (
            <SettingsCommitInput
              id={`fork-step-${step}-options`}
              aria-label={`${step} options`}
              placeholder="key=value, key=value"
              value={optionsText(stepOptions[step])}
              onCommit={(text) =>
                save.mutate({
                  ...jobs,
                  stepOptions: { ...stepOptions, [step]: parseOptions(text) },
                })
              }
            />
          ) : null}
          <PillToggle
            id={`fork-step-${step}`}
            aria-label={`Use ${step} in Beets runs`}
            checked={enabled.includes(step)}
            onChange={(event) => setStep(step, event.target.checked)}
          />
        </SettingsRow>
      ))}
      {steps.length === 0 ? (
        <SettingsRow help="No cleanup or enrichment plugins found in your Beets." />
      ) : null}
    </>
  );
}

function PreviewView({ preview }: { preview: Record<string, unknown> }) {
  const inner = recordOf(preview.preview);
  const sample = stringsOf(inner.sample);
  const skipped = stringsOf(preview.skippedPlugins);
  return (
    <>
      <SettingsRow
        label={`Preview #${String(numberOf(preview.jobId))}`}
        help={`${textOf(inner.kind) === "query" ? "Would touch" : "Dry run printed"} ${String(numberOf(inner.count))} ${textOf(inner.kind) === "query" ? "items" : "lines"}.${preview.writesFiles === true ? " This job writes tags or moves files." : ""}${skipped.length ? ` Not available in your Beets: ${skipped.join(", ")}.` : ""}`}
        tone={preview.writesFiles === true ? "warning" : "default"}
      />
      {sample.length ? (
        <SettingsRow stack label="Sample">
          <ul className="fork-lines">
            {sample.map((line, index) => (
              <li key={String(index)}>{line}</li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
      <SettingsRow stack label="Overlay config (secrets hidden)">
        <pre className="fork-pre">{textOf(preview.overlayYaml)}</pre>
      </SettingsRow>
    </>
  );
}

function RecentRuns({ recent }: { recent: Record<string, unknown>[] }) {
  const [logFor, setLogFor] = useState<number | null>(null);
  const log = useQuery({
    queryKey: ["fork", "beets", "log", logFor],
    enabled: logFor !== null,
    queryFn: ({ signal }) =>
      parseResponse(
        forkClient.beets.runs[":runId"].log.$get(
          { param: { runId: String(logFor ?? 0) } },
          { init: { signal } },
        ),
      ),
  });
  return (
    <>
      {recent.slice(0, 8).map((job) => {
        const runId = numberOf(job.runId, 0);
        return (
          <SettingsRow
            key={String(numberOf(job.id))}
            label={`${textOf(job.kind)} #${String(numberOf(job.id))}: ${textOf(job.runStatus) || textOf(job.status)}`}
            help={formatTime(job.finishedAt ?? job.createdAt)}
          >
            {runId ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setLogFor(logFor === runId ? null : runId)}
              >
                {logFor === runId ? "Hide log" : "Show log"}
              </button>
            ) : null}
          </SettingsRow>
        );
      })}
      {logFor !== null && log.data ? (
        <SettingsRow stack label={`Run ${String(logFor)} log`}>
          <pre className="fork-pre">{stringsOf(recordOf(log.data).lines).join("\n")}</pre>
        </SettingsRow>
      ) : null}
    </>
  );
}

type JobRequest = { kind: string; query: string; paths: string };

function JobFields({
  jobs,
  request,
  onChange,
}: {
  jobs: Record<string, unknown>[];
  request: JobRequest;
  onChange: (request: JobRequest) => void;
}) {
  const current = jobs.find((job) => job.kind === request.kind);
  return (
    <>
      <SettingsRow label="Job" htmlFor="fork-beets-job" help={textOf(current?.description)}>
        <Select<string>
          id="fork-beets-job"
          aria-label="Job"
          value={request.kind}
          options={jobs.map((job) => ({
            value: textOf(job.kind),
            label: `${textOf(job.label)}${job.available === true ? "" : " (plugin not available)"}`,
            disabled: job.available !== true,
          }))}
          onChange={(kind) => onChange({ ...request, kind })}
        />
      </SettingsRow>
      <SettingsRow
        label="Beets query"
        htmlFor="fork-beets-query"
        help="Optional, e.g. artist:Drake or added:-7d.."
      >
        <SettingsCommitInput
          id="fork-beets-query"
          autoComplete="off"
          value={request.query}
          onCommit={(query) => onChange({ ...request, query })}
        />
      </SettingsRow>
      {current?.takesPaths === true ? (
        <SettingsRow
          label="Folders to import"
          htmlFor="fork-beets-paths"
          help="Comma-separated, as Beets sees them."
        >
          <SettingsCommitInput
            id="fork-beets-paths"
            autoComplete="off"
            value={request.paths}
            onCommit={(paths) => onChange({ ...request, paths })}
          />
        </SettingsRow>
      ) : null}
    </>
  );
}

const jobJson = (request: JobRequest) => ({
  kind: kindValue(request.kind),
  query: request.query.trim() ? request.query.trim().split(/\s+/) : [],
  paths: request.paths
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean),
});

function useJobActions(setMessage: (message: string | null) => void) {
  const queryClient = useQueryClient();
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const settled = () => queryClient.invalidateQueries({ queryKey: JOBS_KEY });
  const runPreview = useMutation({
    mutationFn: (request: JobRequest) =>
      parseResponse(jobsApi.preview.$post({ json: jobJson(request) })),
    onSuccess: (data) => {
      setPreview(recordOf(recordOf(data).preview));
      setMessage(null);
    },
  });
  const approve = useMutation({
    mutationFn: (json: { jobId: number; hash: string }) =>
      parseResponse(jobsApi.approve.$post({ json })),
    onSuccess: (data) => {
      setPreview(null);
      setMessage(`Started run #${String(numberOf(recordOf(data).runId))}. Its log appears below.`);
    },
    onSettled: settled,
  });
  const discard = useMutation({
    mutationFn: (jobId: number) =>
      parseResponse(jobsApi[":runId"].discard.$post({ param: { runId: String(jobId) } })),
    onSuccess: () => setPreview(null),
    onSettled: settled,
  });
  return {
    preview,
    runPreview,
    approve,
    discard,
    failure: runPreview.error ?? approve.error ?? discard.error,
    busy: runPreview.isPending || approve.isPending || discard.isPending,
  };
}

function JobActions({
  actions,
  request,
  runnable,
  message,
}: {
  actions: ReturnType<typeof useJobActions>;
  request: JobRequest;
  runnable: boolean;
  message: string | null;
}) {
  const { preview, runPreview, approve, discard, failure, busy } = actions;
  return (
    <SettingsActions status={actionStatus(failure, message, "Beets job failed")}>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={busy || !runnable}
        onClick={() => runPreview.mutate(request)}
      >
        {runPreview.isPending ? "Previewing…" : "Preview job"}
      </button>
      {preview ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => discard.mutate(numberOf(preview.jobId))}
        >
          Discard
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={!preview || busy}
        onClick={() =>
          preview && approve.mutate({ jobId: numberOf(preview.jobId), hash: textOf(preview.hash) })
        }
      >
        {approve.isPending ? "Starting…" : "Approve and run"}
      </button>
    </SettingsActions>
  );
}

export function BeetsJobsPanel() {
  const state = useQuery({
    queryKey: JOBS_KEY,
    queryFn: ({ signal }) => parseResponse(jobsApi.$get({}, { init: { signal } })),
  });
  const [request, setRequest] = useState<JobRequest>({ kind: "fetchart", query: "", paths: "" });
  const [message, setMessage] = useState<string | null>(null);
  const actions = useJobActions(setMessage);
  if (state.isPending) return <DotLoader size="sm" />;
  if (state.isError)
    return (
      <SettingsNote tone="error">{errorText(state.error, "Couldn't load Beets jobs")}</SettingsNote>
    );
  const data = recordOf(state.data);
  const runnable = data.runnable === true;
  return (
    <SettingsGroup
      title="Beets jobs"
      note="Aurral runs only allowlisted Beets commands, with an overlay config in its own data folder. Every job is previewed first; you approve that exact preview."
    >
      {runnable ? null : (
        <SettingsNote tone="warning">
          Beets is not reachable, so jobs cannot run. Check the connection above.
        </SettingsNote>
      )}
      <StepSettings stepPlugins={stringsOf(data.stepPlugins)} />
      <JobFields jobs={listOf(data.jobs).map(recordOf)} request={request} onChange={setRequest} />
      {actions.preview ? <PreviewView preview={actions.preview} /> : null}
      <JobActions actions={actions} request={request} runnable={runnable} message={message} />
      <RecentRuns recent={listOf(data.recent).map(recordOf)} />
    </SettingsGroup>
  );
}

const JOB_KINDS = [
  "import",
  "mbsync",
  "fetchart",
  "embedart",
  "lyrics",
  "lastgenre",
  "replaygain",
  "scrub",
  "ftintitle",
  "zero",
  "fingerprint",
] as const satisfies readonly BeetsJobKind[];
type JobKind = (typeof JOB_KINDS)[number];
const kindValue = (value: string): JobKind =>
  JOB_KINDS.find((entry) => entry === value) ?? "fetchart";
