// Preview -> approve -> apply -> revert bookkeeping in fork.db for changes the
// fork makes to aurral.db (ID correction, /run/media path fix, clean-version
// stripping). A run is created by a preview; apply must quote the preview's
// run id AND plan hash; every touched row's before/after lands in
// fork_change_items so revert can put it back.

import type Database from "better-sqlite3";

export type ChangeKind = "idCorrection" | "pathFix" | "cleanVersion";
export type ChangeStatus = "previewed" | "applied" | "reverted" | "stale" | "failed" | "discarded";

export type ChangeItem = {
  target: string;
  targetId: string;
  action: string;
  before: unknown;
  after: unknown;
};

export type LogEntry = { at: number; message: string };

type RunRow = {
  id: number;
  kind: ChangeKind;
  status: ChangeStatus;
  plan_hash: string;
  options_json: string;
  summary_json: string;
  sample_json: string;
  log_json: string;
  error: string | null;
  created_at: number;
  applied_at: number | null;
  reverted_at: number | null;
};

const parse = (json: string | null, fallback: unknown): unknown => {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
};

export class ChangeRunError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409 = 409) {
    super(message);
    this.name = "ChangeRunError";
    this.status = status;
  }
}

function parseLog(json: string): LogEntry[] {
  const value = parse(json, []);
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) =>
    typeof entry === "object" &&
    entry !== null &&
    "at" in entry &&
    "message" in entry &&
    typeof entry.at === "number" &&
    typeof entry.message === "string"
      ? [{ at: entry.at, message: entry.message }]
      : [],
  );
}

const view = (row: RunRow) => ({
  id: row.id,
  kind: row.kind,
  status: row.status,
  planHash: row.plan_hash,
  options: parse(row.options_json, {}),
  summary: parse(row.summary_json, {}),
  sample: parse(row.sample_json, []),
  log: parseLog(row.log_json),
  error: row.error,
  createdAt: row.created_at,
  appliedAt: row.applied_at,
  revertedAt: row.reverted_at,
});

export type ChangeRunView = ReturnType<typeof view>;

export function createChangeRun(
  db: Database.Database,
  kind: ChangeKind,
  run: { planHash: string; options: unknown; summary: unknown; sample: unknown },
) {
  const result = db
    .prepare(
      "INSERT INTO fork_change_runs (kind, status, plan_hash, options_json, summary_json, sample_json) VALUES (?, 'previewed', ?, ?, ?, ?)",
    )
    .run(
      kind,
      run.planHash,
      JSON.stringify(run.options),
      JSON.stringify(run.summary),
      JSON.stringify(run.sample),
    );
  return Number(result.lastInsertRowid);
}

export function getChangeRun(db: Database.Database, kind: ChangeKind, id: number) {
  const row = db
    .prepare<[number, string], RunRow>("SELECT * FROM fork_change_runs WHERE id = ? AND kind = ?")
    .get(id, kind);
  return row ? view(row) : null;
}

export function listChangeRuns(db: Database.Database, kind: ChangeKind, limit = 10) {
  return db
    .prepare<[string, number], RunRow>(
      "SELECT * FROM fork_change_runs WHERE kind = ? ORDER BY id DESC LIMIT ?",
    )
    .all(kind, limit)
    .map(view);
}

/** The run must exist, be a preview, and match the approved hash. */
export function requireApprovablePreview(
  db: Database.Database,
  kind: ChangeKind,
  id: number,
  hash: string,
) {
  const run = getChangeRun(db, kind, id);
  if (!run) throw new ChangeRunError("Unknown preview.", 404);
  if (run.status !== "previewed")
    throw new ChangeRunError(`This preview is already ${run.status}.`);
  if (run.planHash !== hash) throw new ChangeRunError("The approval doesn't match this preview.");
  return run;
}

const STATUS_STAMPS: Partial<Record<ChangeStatus, string>> = {
  applied: ", applied_at = unixepoch()",
  reverted: ", reverted_at = unixepoch()",
};

export function setRunStatus(
  db: Database.Database,
  id: number,
  status: ChangeStatus,
  extra: { log?: LogEntry[]; error?: string | null; summary?: unknown } = {},
) {
  const stamp = STATUS_STAMPS[status] ?? "";
  db.prepare(
    `UPDATE fork_change_runs SET status = ?, error = coalesce(?, error),
       log_json = coalesce(?, log_json), summary_json = coalesce(?, summary_json)${stamp} WHERE id = ?`,
  ).run(
    status,
    extra.error ?? null,
    extra.log ? JSON.stringify(extra.log) : null,
    extra.summary === undefined ? null : JSON.stringify(extra.summary),
    id,
  );
}

export function saveChangeItems(
  db: Database.Database,
  runId: number,
  items: readonly ChangeItem[],
) {
  const insert = db.prepare(
    "INSERT INTO fork_change_items (run_id, seq, target, target_id, action, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    // Append after any items already recorded for this run: apply flows save
    // once, but follow-up passes (e.g. clean-version replacements recorded
    // under the flagging run) add their items later without erasing the rest.
    const offset =
      db
        .prepare<[number], { next: number }>(
          "SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM fork_change_items WHERE run_id = ?",
        )
        .get(runId)?.next ?? 0;
    items.forEach((item, index) =>
      insert.run(
        runId,
        offset + index,
        item.target,
        item.targetId,
        item.action,
        item.before === undefined ? null : JSON.stringify(item.before),
        item.after === undefined ? null : JSON.stringify(item.after),
      ),
    );
  })();
}

export function loadChangeItems(db: Database.Database, runId: number): ChangeItem[] {
  return db
    .prepare<
      [number],
      {
        target: string;
        target_id: string;
        action: string;
        before_json: string | null;
        after_json: string | null;
      }
    >(
      "SELECT target, target_id, action, before_json, after_json FROM fork_change_items WHERE run_id = ? ORDER BY seq",
    )
    .all(runId)
    .map((row) => ({
      target: row.target,
      targetId: row.target_id,
      action: row.action,
      before: parse(row.before_json, null),
      after: parse(row.after_json, null),
    }));
}

/** The run must be applied (and the latest applied run of its kind, so reverts unwind in order). */
export function requireRevertable(db: Database.Database, kind: ChangeKind, id: number) {
  const run = getChangeRun(db, kind, id);
  if (!run) throw new ChangeRunError("Unknown run.", 404);
  if (run.status !== "applied")
    throw new ChangeRunError(`Only an applied run can be reverted (this one is ${run.status}).`);
  const later = db
    .prepare<[string, number], { id: number }>(
      "SELECT id FROM fork_change_runs WHERE kind = ? AND status = 'applied' AND id > ? LIMIT 1",
    )
    .get(kind, id);
  if (later)
    throw new ChangeRunError(`Revert run ${later.id} first; it was applied after this one.`);
  return run;
}

export const logger = () => {
  const entries: LogEntry[] = [];
  return {
    entries,
    add(message: string) {
      entries.push({ at: Math.floor(Date.now() / 1000), message });
    },
  };
};
