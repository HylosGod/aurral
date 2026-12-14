// Shared preview -> approve -> apply -> revert panel for fork changes to
// aurral.db (ID correction, the /run/media path fix). Apply sends back the
// exact run id and hash of the preview on screen; the server refuses anything
// else and re-checks the data before writing.

import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DotLoader } from "../components/DotLoader";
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
  itemLine,
  listOf,
  logLines,
  numberOf,
  recordOf,
  summaryText,
  textOf,
} from "./forkUi.ts";

export type ChangeRunApi = {
  key: readonly string[];
  list: (signal: AbortSignal) => Promise<unknown>;
  preview: () => Promise<unknown>;
  apply: (approval: { runId: number; hash: string }) => Promise<unknown>;
  revert: (runId: number) => Promise<unknown>;
};

type Preview = {
  runId: number;
  hash: string;
  summary: unknown;
  items: unknown[];
  conflicts: unknown[];
};

function readPreview(data: unknown): Preview | null {
  const preview = recordOf(recordOf(data).preview);
  const runId = numberOf(preview.runId, 0);
  const hash = textOf(preview.hash);
  if (!runId || !hash) return null;
  return {
    runId,
    hash,
    summary: preview.summary,
    items: listOf(preview.items),
    conflicts: listOf(preview.conflicts),
  };
}

function PreviewView({ preview }: { preview: Preview }) {
  return (
    <>
      <SettingsRow
        label={`Preview #${String(preview.runId)}`}
        help={summaryText(preview.summary) || "Nothing to change."}
      />
      {preview.items.length ? (
        <SettingsRow stack label="Sample of changes">
          <ul className="fork-lines">
            {preview.items.map((item, index) => (
              <li key={String(index)}>{itemLine(item)}</li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
      {preview.conflicts.length ? (
        <SettingsRow stack label="Skipped (conflicts)" tone="warning">
          <ul className="fork-lines">
            {preview.conflicts.map((item, index) => (
              <li key={String(index)}>{itemLine(item)}</li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
    </>
  );
}

function RunHistory({
  api,
  onRevert,
  busy,
}: {
  api: ChangeRunApi;
  onRevert: (runId: number) => void;
  busy: boolean;
}) {
  const runs = useQuery({ queryKey: api.key, queryFn: ({ signal }) => api.list(signal) });
  if (runs.isPending) return <DotLoader size="sm" />;
  if (runs.isError)
    return (
      <SettingsNote tone="error">{errorText(runs.error, "Couldn't load past runs")}</SettingsNote>
    );
  const list = listOf(recordOf(runs.data).runs)
    .map(recordOf)
    .filter((run) => run.status !== "previewed");
  if (!list.length) return null;
  return list.slice(0, 5).map((run) => {
    const id = numberOf(run.id, 0);
    const status = textOf(run.status);
    const log = logLines(run.log);
    return (
      <SettingsRow
        key={String(id)}
        label={`Run #${String(id)}: ${status}`}
        help={[
          formatTime(run.appliedAt ?? run.createdAt),
          summaryText(run.summary),
          log.at(-1) ?? "",
        ]
          .filter(Boolean)
          .join(" · ")}
        tone={status === "stale" || status === "failed" ? "warning" : "default"}
      >
        {status === "applied" ? (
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
  });
}

export function ChangeRunPanel({
  title,
  note,
  api,
  controls,
}: {
  title: string;
  note: string;
  api: ChangeRunApi;
  controls?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const settled = () => queryClient.invalidateQueries({ queryKey: api.key });
  const runPreview = useMutation({
    mutationFn: api.preview,
    onSuccess: (data) => {
      setPreview(readPreview(data));
      setMessage(null);
    },
  });
  const apply = useMutation({
    mutationFn: api.apply,
    onSuccess: (data) => {
      const result = recordOf(recordOf(data).result);
      setPreview(null);
      setMessage(`${textOf(result.status, "done")}. ${logLines(result.log).join(" ")}`);
    },
    onSettled: settled,
  });
  const revert = useMutation({
    mutationFn: api.revert,
    onSuccess: (data) => {
      const result = recordOf(recordOf(data).result);
      setMessage(
        `Reverted run #${String(numberOf(result.runId))}: ${String(numberOf(result.restored))} rows restored.`,
      );
    },
    onSettled: settled,
  });
  const failure = runPreview.error ?? apply.error ?? revert.error;
  const busy = runPreview.isPending || apply.isPending || revert.isPending;
  return (
    <SettingsGroup title={title} note={note}>
      {controls}
      {preview ? <PreviewView preview={preview} /> : null}
      <SettingsActions status={actionStatus(failure, message, "That didn't work")}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => runPreview.mutate()}
        >
          {runPreview.isPending ? "Previewing…" : "Preview"}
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
      <RunHistory api={api} onRevert={(runId) => revert.mutate(runId)} busy={busy} />
    </SettingsGroup>
  );
}
