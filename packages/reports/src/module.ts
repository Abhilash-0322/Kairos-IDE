// The storage handler module for M11 (M5 section 5.1). kairosd passes REPORTS_HANDLER_MODULE in
// `handlerModules`; it runs inside the writer and reader workers, so it imports nothing from
// kairosd and nothing from @kairos/analytics (reports never depend on analytics loading).
//
// Writer handlers (each appends `report.updated` on the `report` aggregate when a row changes):
// - reports.start            command or apply: insert a running row, or answer the running row
//                            for the same kind and scope (section 4 rule 6). A scheduled start
//                            also advances its schedule in the same transaction.
// - reports.progress         apply: a running row's message.
// - reports.finish           apply: running -> completed | failed | interrupted, with artifact,
//                            provenance and error. A row no longer running is left alone.
// - reports.cancel           command: running -> interrupted; a finished run answers unchanged.
// - reports.mark_read        command: sets viewed_at on a completed run.
// - reports.interrupt_all    apply: every running row -> interrupted (coordinator start).
// - reports.schedule_set     command: insert or replace a schedule.
// - reports.schedule_delete  command: clears reports.schedule_id, then deletes.
// Reader queries: reports.get, reports.list, reports.receipt, reports.schedules, reports.due,
// reports.scope_exists, reports.user_data (the R3 dataset, counts and labels only).
import { refuse, type DomainQueryDb, type DomainTx } from "@kairos/domain";
import { ERROR_MAX, MESSAGE_MAX, capText, runOf, scheduleOf, type ReportRow, type ReportRun, type ReportSchedule, type ScheduleRow } from "./types.js";

export const REPORTS_HANDLER_MODULE = new URL("./module.js", import.meta.url).href;
export const REPORT_UPDATED_EVENT = "report.updated";

export interface StartArgs {
  id: string;
  kind: string;
  scope_type: string;
  scope_id: string | null;
  period_from: number;
  period_to: number;
  params_json: string;
  trigger: "on_demand" | "scheduled";
  schedule_id: string | null;
  message: string;
  /** Scheduled starts only: the schedule's next run time after this one. */
  next_run_at?: number;
}

export interface FinishArgs {
  id: string;
  phase: "completed" | "failed" | "interrupted";
  message: string;
  error: string | null;
  artifact_path: string | null;
  artifact_sha256: string | null;
  artifact_bytes: number | null;
  data_sha256: string | null;
  provenance_json: string | null;
}

export interface ScheduleSetArgs {
  id: string;
  kind: string;
  scope_type: string;
  scope_id: string | null;
  params_json: string;
  cadence: string;
  at_minute: number;
  weekday: number | null;
  enabled: boolean;
  next_run_at: number;
  /**
   * Outline 2.3 preservation rule (the maintainer, 2026-12-02): optional fields the request omitted. On an
   * update they keep their stored values, so a client that does not know (or did not send) a field
   * never resets it; only an explicit value, including null, changes it. Ignored on insert.
   */
  keep?: ("scope" | "params" | "enabled")[];
}

const getRun = (db: DomainQueryDb, id: string): ReportRow | null => (db.get("SELECT * FROM reports WHERE id = ?", id) as ReportRow | undefined) ?? null;

function emit(tx: DomainTx, row: ReportRow): void {
  tx.appendEvent(REPORT_UPDATED_EVENT, { type: "report", id: row.id }, { report_id: row.id, kind: row.kind, phase: row.phase, unread: row.phase === "completed" && row.viewed_at === null });
}

/** Answers the wire form, so a replayed receipt answers exactly what the first call did. */
function start(tx: DomainTx, raw: unknown): { report: ReportRun; existing: boolean } {
  const a = raw as StartArgs;
  const running = tx.get("SELECT * FROM reports WHERE kind = ? AND scope_type = ? AND ifnull(scope_id, '') = ifnull(?, '') AND phase = 'running'", a.kind, a.scope_type, a.scope_id) as ReportRow | undefined;
  if (a.trigger === "scheduled" && a.schedule_id !== null && a.next_run_at !== undefined) {
    tx.run("UPDATE report_schedules SET last_run_at = ?, next_run_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", tx.now(), a.next_run_at, tx.now(), a.schedule_id);
  }
  if (running !== undefined) return { report: runOf(running), existing: true };
  if (a.scope_type !== "all") {
    const table = a.scope_type === "task" ? "tasks" : "projects";
    if (tx.get(`SELECT 1 FROM ${table} WHERE id = ?`, a.scope_id) === undefined) refuse("E_NOT_FOUND", `${a.scope_type} ${a.scope_id} does not exist`);
  }
  const now = tx.now();
  tx.run(
    `INSERT INTO reports (id, kind, scope_type, scope_id, period_from, period_to, params_json, trigger, schedule_id, phase, message, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
    a.id, a.kind, a.scope_type, a.scope_id, a.period_from, a.period_to, a.params_json, a.trigger, a.schedule_id, capText(a.message, MESSAGE_MAX), now, now,
  );
  const row = getRun(tx, a.id) as ReportRow;
  emit(tx, row);
  return { report: runOf(row), existing: false };
}

function progress(tx: DomainTx, raw: unknown): boolean {
  const a = raw as { id: string; message: string };
  const changed = tx.run("UPDATE reports SET message = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND phase = 'running'", capText(a.message, MESSAGE_MAX), tx.now(), a.id).changes > 0;
  if (changed) emit(tx, getRun(tx, a.id) as ReportRow);
  return changed;
}

function finish(tx: DomainTx, raw: unknown): ReportRow | null {
  const a = raw as FinishArgs;
  const now = tx.now();
  const changed =
    tx.run(
      `UPDATE reports SET phase = ?, message = ?, error = ?, finished_at = ?, updated_at = ?, artifact_path = ?, artifact_sha256 = ?,
         artifact_bytes = ?, data_sha256 = ?, provenance_json = ?, revision = revision + 1
       WHERE id = ? AND phase = 'running'`,
      a.phase, capText(a.message, MESSAGE_MAX), a.error === null ? null : capText(a.error, ERROR_MAX), now, now, a.artifact_path, a.artifact_sha256,
      a.artifact_bytes, a.data_sha256, a.provenance_json, a.id,
    ).changes > 0;
  const row = getRun(tx, a.id);
  if (changed && row !== null) emit(tx, row);
  return changed ? row : null;
}

function cancel(tx: DomainTx, raw: unknown): { report: ReportRun; cancelled: boolean } {
  const id = (raw as { id: string }).id;
  if (getRun(tx, id) === null) refuse("E_NOT_FOUND", `report ${id} does not exist`);
  const row = finish(tx, { id, phase: "interrupted", message: "cancelled", error: null, artifact_path: null, artifact_sha256: null, artifact_bytes: null, data_sha256: null, provenance_json: null });
  return { report: runOf(row ?? (getRun(tx, id) as ReportRow)), cancelled: row !== null };
}

function markRead(tx: DomainTx, raw: unknown): { report: ReportRun } {
  const id = (raw as { id: string }).id;
  const row = getRun(tx, id);
  if (row === null) return refuse("E_NOT_FOUND", `report ${id} does not exist`);
  if (row.phase === "completed" && row.viewed_at === null) {
    tx.run("UPDATE reports SET viewed_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", tx.now(), tx.now(), id);
    const next = getRun(tx, id) as ReportRow;
    emit(tx, next);
    return { report: runOf(next) };
  }
  return { report: runOf(row) };
}

function interruptAll(tx: DomainTx, raw: unknown): number {
  const message = (raw as { message?: string } | null)?.message ?? "coordinator restarted";
  const ids = (tx.all("SELECT id FROM reports WHERE phase = 'running'") as { id: string }[]).map((r) => r.id);
  for (const id of ids) finish(tx, { id, phase: "interrupted", message, error: null, artifact_path: null, artifact_sha256: null, artifact_bytes: null, data_sha256: null, provenance_json: null });
  return ids.length;
}

function scheduleSet(tx: DomainTx, raw: unknown): { schedule: ReportSchedule } {
  let a = raw as ScheduleSetArgs;
  const stored = tx.get("SELECT scope_type, scope_id, params_json, enabled FROM report_schedules WHERE id = ?", a.id) as { scope_type: string; scope_id: string | null; params_json: string; enabled: number } | undefined;
  if (stored !== undefined && a.keep !== undefined) {
    const keep = new Set(a.keep);
    a = {
      ...a,
      ...(keep.has("scope") ? { scope_type: stored.scope_type, scope_id: stored.scope_id } : {}),
      ...(keep.has("params") ? { params_json: stored.params_json } : {}),
      ...(keep.has("enabled") ? { enabled: stored.enabled === 1 } : {}),
    };
  }
  if (a.scope_type !== "all") {
    const table = a.scope_type === "task" ? "tasks" : "projects";
    if (tx.get(`SELECT 1 FROM ${table} WHERE id = ?`, a.scope_id) === undefined) refuse("E_NOT_FOUND", `${a.scope_type} ${a.scope_id} does not exist`);
  }
  const now = tx.now();
  const prior = tx.get("SELECT created_at FROM report_schedules WHERE id = ?", a.id) as { created_at: number } | undefined;
  if (prior === undefined) {
    tx.run(
      `INSERT INTO report_schedules (id, kind, scope_type, scope_id, params_json, cadence, at_minute, weekday, enabled, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id, a.kind, a.scope_type, a.scope_id, a.params_json, a.cadence, a.at_minute, a.weekday, a.enabled ? 1 : 0, a.next_run_at, now, now,
    );
  } else {
    tx.run(
      `UPDATE report_schedules SET kind = ?, scope_type = ?, scope_id = ?, params_json = ?, cadence = ?, at_minute = ?, weekday = ?, enabled = ?,
         next_run_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
      a.kind, a.scope_type, a.scope_id, a.params_json, a.cadence, a.at_minute, a.weekday, a.enabled ? 1 : 0, a.next_run_at, now, a.id,
    );
  }
  tx.appendEvent("report.schedule_updated", { type: "report_schedule", id: a.id }, { schedule_id: a.id, deleted: false });
  return { schedule: scheduleOf(tx.get("SELECT * FROM report_schedules WHERE id = ?", a.id) as ScheduleRow) };
}

function scheduleDelete(tx: DomainTx, raw: unknown): Record<string, never> {
  const id = (raw as { id: string }).id;
  if (tx.get("SELECT 1 FROM report_schedules WHERE id = ?", id) === undefined) refuse("E_NOT_FOUND", `schedule ${id} does not exist`);
  tx.run("UPDATE reports SET schedule_id = NULL WHERE schedule_id = ?", id);
  tx.run("DELETE FROM report_schedules WHERE id = ?", id);
  tx.appendEvent("report.schedule_updated", { type: "report_schedule", id }, { schedule_id: id, deleted: true });
  return {};
}

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "reports.start": start,
  "reports.progress": progress,
  "reports.finish": finish,
  "reports.cancel": cancel,
  "reports.mark_read": markRead,
  "reports.interrupt_all": interruptAll,
  "reports.schedule_set": scheduleSet,
  "reports.schedule_delete": scheduleDelete,
};

// ------------------------------------------------------------------ reader queries

/** Rows the R3 user report reads. Labels and counts only: no prompt, transcript, or terminal text. */
export interface UserData {
  tasks: { id: string; key: string; title: string; status: string; project_id: string; project_name: string }[];
  agents: { id: string; task_id: string; provider: string; provider_session_id: string | null; title: string | null; stage: string; created_at: number; updated_at: number }[];
  sessions: { id: string; task_id: string; agent_id: string; state: string; epoch: number; created_at: number; updated_at: number }[];
  completions: { id: string; agent_id: string; task_id: string; verified: number; review_state: string; validation_count: number; created_at: number }[];
  attention: { id: string; task_id: string | null; agent_id: string | null; kind: string; raised_at: number; acknowledged_at: number | null; resolved_at: number | null; resolution: string | null }[];
  usage: { task_id: string | null; provider: string | null; model: string | null; day_ts: number; component: string; estimated_input_tokens: number; actual_input_tokens: number | null; actual_output_tokens: number | null; cached_input_tokens: number | null; run_id: string | null }[];
}

function scopeClause(scope_type: string, alias: string): string {
  if (scope_type === "task") return ` AND ${alias}.id = ?`;
  if (scope_type === "project") return ` AND ${alias}.project_id = ?`;
  return "";
}

function userData(db: DomainQueryDb, raw: unknown): UserData {
  const q = raw as { scope_type: string; scope_id: string | null; from: number; to: number };
  const scopeArgs = q.scope_type === "all" ? [] : [q.scope_id];
  // Tasks touched in the period: any agent, session, completion, attention, or usage row in it.
  const tasks = db.all(
    `SELECT t.id, t.key, t.title, t.status, t.project_id, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
     WHERE 1 = 1${scopeClause(q.scope_type, "t")}
       AND (t.updated_at >= ? OR EXISTS (SELECT 1 FROM agents a WHERE a.task_id = t.id AND a.updated_at >= ?)
            OR EXISTS (SELECT 1 FROM attention x WHERE x.task_id = t.id AND x.updated_at >= ?)
            OR EXISTS (SELECT 1 FROM usage_events u WHERE u.task_id = t.id AND u.ts >= ? AND u.ts < ?))
       AND t.created_at < ?
     ORDER BY t.key`,
    ...scopeArgs, q.from, q.from, q.from, q.from, q.to, q.to,
  ) as UserData["tasks"];
  const ids = tasks.map((t) => t.id);
  if (ids.length === 0) return { tasks, agents: [], sessions: [], completions: [], attention: [], usage: [] };
  const inList = `(${ids.map(() => "?").join(", ")})`;
  const agents = db.all(
    `SELECT id, task_id, provider, provider_session_id, title, stage, created_at, updated_at FROM agents WHERE task_id IN ${inList} ORDER BY created_at`,
    ...ids,
  ) as UserData["agents"];
  const sessions = db.all(
    `SELECT id, task_id, agent_id, state, epoch, created_at, updated_at FROM sessions WHERE task_id IN ${inList} AND created_at < ? AND updated_at >= ?`,
    ...ids, q.to, q.from,
  ) as UserData["sessions"];
  const completions = db.all(
    `SELECT c.id, c.agent_id, a.task_id, c.verified, c.review_state, json_array_length(c.validation_artifacts_json) AS validation_count, c.created_at
     FROM completions c JOIN agents a ON a.id = c.agent_id WHERE a.task_id IN ${inList} AND c.created_at >= ? AND c.created_at < ? ORDER BY c.created_at`,
    ...ids, q.from, q.to,
  ) as UserData["completions"];
  const attention = db.all(
    `SELECT id, task_id, agent_id, kind, raised_at, acknowledged_at, resolved_at, resolution FROM attention
     WHERE task_id IN ${inList} AND (raised_at < ?) AND (resolved_at IS NULL OR resolved_at >= ?) ORDER BY raised_at`,
    ...ids, q.to, q.from,
  ) as UserData["attention"];
  const usage = db.all(
    `SELECT u.task_id, u.provider, u.model, u.ts AS day_ts, u.component, u.estimated_input_tokens, u.actual_input_tokens, u.actual_output_tokens,
       u.cached_input_tokens, u.run_id
     FROM usage_events u
     WHERE u.revision = (SELECT max(v.revision) FROM usage_events v WHERE v.id = u.id) AND u.ts >= ? AND u.ts < ? AND u.task_id IN ${inList}
     ORDER BY u.ts`,
    q.from, q.to, ...ids,
  ) as UserData["usage"];
  return { tasks, agents, sessions, completions, attention, usage };
}

/** Latest-revision usage rows in the period, for the R1 report (counts only). */
function usageRows(db: DomainQueryDb, raw: unknown): (UserData["usage"][number] & { characters: number; project_id: string | null })[] {
  const q = raw as { scope_type: string; scope_id: string | null; from: number; to: number };
  const scope = q.scope_type === "task" ? " AND u.task_id = ?" : q.scope_type === "project" ? " AND t.project_id = ?" : "";
  return db.all(
    `SELECT u.task_id, t.project_id, u.provider, u.model, u.ts AS day_ts, u.component, u.characters, u.estimated_input_tokens, u.actual_input_tokens,
       u.actual_output_tokens, u.cached_input_tokens, u.run_id
     FROM usage_events u LEFT JOIN tasks t ON t.id = u.task_id
     WHERE u.revision = (SELECT max(v.revision) FROM usage_events v WHERE v.id = u.id) AND u.ts >= ? AND u.ts < ?${scope}
     ORDER BY u.ts`,
    q.from, q.to, ...(q.scope_type === "all" ? [] : [q.scope_id]),
  ) as (UserData["usage"][number] & { characters: number; project_id: string | null })[];
}

export const queries = {
  "reports.get": (db: DomainQueryDb, raw: unknown): ReportRow | null => getRun(db, (raw as { id: string }).id),
  "reports.list": (db: DomainQueryDb, raw: unknown): { rows: ReportRow[]; unread: number } => {
    const q = raw as { kind: string | null; unread_only: boolean; limit: number };
    const where = ["1 = 1"];
    const args: unknown[] = [];
    if (q.kind !== null) {
      where.push("kind = ?");
      args.push(q.kind);
    }
    if (q.unread_only) where.push("phase = 'completed' AND viewed_at IS NULL");
    const rows = db.all(`SELECT * FROM reports WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id DESC LIMIT ?`, ...args, q.limit) as ReportRow[];
    const unread = (db.get("SELECT count(*) AS n FROM reports WHERE phase = 'completed' AND viewed_at IS NULL") as { n: number }).n;
    return { rows, unread };
  },
  "reports.receipt": (db: DomainQueryDb, raw: unknown): unknown => db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as { command_id: string }).command_id) ?? null,
  "reports.schedules": (db: DomainQueryDb): ScheduleRow[] => db.all("SELECT * FROM report_schedules ORDER BY created_at, id") as ScheduleRow[],
  "reports.due": (db: DomainQueryDb, raw: unknown): ScheduleRow[] =>
    db.all("SELECT * FROM report_schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at", (raw as { now: number }).now) as ScheduleRow[],
  "reports.next_due": (db: DomainQueryDb): { next_run_at: number | null } =>
    db.get("SELECT min(next_run_at) AS next_run_at FROM report_schedules WHERE enabled = 1") as { next_run_at: number | null },
  "reports.user_data": userData,
  "reports.usage_rows": usageRows,
};
