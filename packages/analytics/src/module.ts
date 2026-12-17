// The handler module the storage workers import (M5 section 5.1). kairosd passes
// ANALYTICS_HANDLER_MODULE in `handlerModules`; functions never cross the worker boundary.
//
// Telemetry batches (M5 section 3.4): one transaction per batch. Each row's task_id (or agent_id)
// is checked before it joins; a row that still fails on a constraint is dropped alone. SQLite
// rolls back only the failing statement on a constraint error (ON CONFLICT ABORT), so the other
// rows of the batch commit, with no retry pass. Any other error (disk full, I/O) is rethrown and
// the whole batch rolls back, because SQLite may have ended the transaction itself.
import { refuse, statusCaptureMatches, statusViewProblems, validateHistoricalGeneration, type DomainQueryDb, type DomainTx } from "@kairos/domain";
import { LATEST_ROWS_SQL, SUPERSEDED_SQL, aggregateUsage, parseUsageQuery, type LatestRow, type UsageQueryResult } from "./aggregate.js";
import { USAGE_COLUMNS, type UsageRow } from "./event.js";
import type { BatchResult } from "./recorder.js";
import { EVENT_SESSION_TOTALS_SQL, type EventSessionTotals } from "./transcript.js";
import { USAGE_SESSION_AGENTS_SQL, type SessionAgentRow } from "./sessions.js";
import {
  STATUS_LIMITS,
  armsProblems,
  isStatusCaptureStamp,
  p95,
  validateSampleRow,
  type ExpiryEstimate,
  type StatusFeedbackInput,
  type StatusSampleRow,
} from "./status.js";

const INSERT_USAGE = `INSERT INTO usage_events (${USAGE_COLUMNS.join(", ")}) VALUES (${USAGE_COLUMNS.map(() => "?").join(", ")})`;

const isConstraint = (error: unknown): boolean => String((error as { code?: unknown })?.code ?? "").startsWith("SQLITE_CONSTRAINT");
const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 200);

function rowsOf(args: unknown): unknown[] {
  const rows = (args as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) refuse("E_INVALID_ARGUMENT", "rows must be an array");
  return rows as unknown[];
}

/** `usage.append_batch`: usage_events rows already normalized by the recorder. */
export function appendUsageBatch(tx: DomainTx, args: unknown): BatchResult {
  const rows = rowsOf(args);
  const result = { accepted: 0, duplicates: 0, dropped: [] as BatchResult["dropped"] };
  rows.forEach((value, index) => {
    if (typeof value !== "object" || value === null) {
      result.dropped.push({ index, reason: "not a row" });
      return;
    }
    const row = value as UsageRow;
    if (row.task_id !== null && row.task_id !== undefined && tx.get("SELECT 1 FROM tasks WHERE id = ?", row.task_id) === undefined) {
      result.dropped.push({ index, reason: "unknown task_id" });
      return;
    }
    if (tx.get("SELECT 1 FROM usage_events WHERE id = ? AND revision = ?", row.id, row.revision) !== undefined) {
      result.duplicates += 1; // idempotent by (id, revision) (M4 section 7.5): a replay is not a drop
      return;
    }
    try {
      tx.run(INSERT_USAGE, ...USAGE_COLUMNS.map((c) => row[c] ?? null));
      result.accepted += 1;
    } catch (error) {
      if (!isConstraint(error)) throw error;
      result.dropped.push({ index, reason: reasonOf(error) });
    }
  });
  return result;
}

/** `status.samples.append_batch`: status_samples rows from the coordinator's sampler. */
export function appendStatusSamples(tx: DomainTx, args: unknown): BatchResult {
  const rows = rowsOf(args);
  const result: BatchResult = { accepted: 0, duplicates: 0, dropped: [] };
  rows.forEach((value, index) => {
    const checked = validateSampleRow(value);
    if (!checked.ok) {
      result.dropped.push({ index, reason: checked.problems.join("; ").slice(0, 200) });
      return;
    }
    const r: StatusSampleRow = checked.row;
    if (tx.get("SELECT 1 FROM agents WHERE id = ?", r.agent_id) === undefined) {
      result.dropped.push({ index, reason: "unknown agent_id" });
      return;
    }
    if (!sampleGenerationMatches(tx, r)) {
      result.dropped.push({ index, reason: "sample generation does not belong to its agent" });
      return;
    }
    if (tx.get("SELECT 1 FROM status_samples WHERE id = ?", r.id) !== undefined) {
      result.duplicates = (result.duplicates ?? 0) + 1;
      return;
    }
    // Historical telemetry is compared to insertion order in its OWN generation.
    // Never apply feedback's current revision/cursor guard to this delayed batch.
    const last = tx.get("SELECT arms_json FROM status_samples WHERE agent_id = ? AND session_id IS ? AND runtime_epoch IS ? ORDER BY rowid DESC LIMIT 1",
      r.agent_id, r.session_id, r.runtime_epoch) as { arms_json: string } | undefined;
    if (last !== undefined) {
      const previous = validateSampleRow({ ...r, arms_json: last.arms_json });
      if (previous.ok && previous.row.arms_json === r.arms_json) {
        result.duplicates = (result.duplicates ?? 0) + 1;
        return;
      }
    }
    try {
      tx.run("INSERT INTO status_samples (id, ts, agent_id, session_id, runtime_epoch, arms_json) VALUES (?, ?, ?, ?, ?, ?)", r.id, r.ts, r.agent_id, r.session_id, r.runtime_epoch, r.arms_json);
      result.accepted += 1;
    } catch (error) {
      if (!isConstraint(error)) throw error;
      result.dropped.push({ index, reason: reasonOf(error) });
    }
  });
  return result;
}

/** A captured generation can be current or preserved by its runtime.started event. */
function sampleGenerationMatches(tx: DomainTx, row: StatusSampleRow): boolean {
  if (row.session_id === null) return row.runtime_epoch === null && row.generation === undefined;
  const ref = row.generation;
  if (ref !== undefined) {
    return ref.agent_id === row.agent_id && ref.session_id === row.session_id && ref.runtime_epoch === row.runtime_epoch && validateHistoricalGeneration(tx, ref);
  }
  // Compatibility rows without an immutable runtime ID can establish current identity only.
  const session = tx.get("SELECT agent_id, epoch FROM sessions WHERE id = ?", row.session_id) as { agent_id: string; epoch: number } | undefined;
  return session?.agent_id === row.agent_id && session.epoch === row.runtime_epoch;
}

export interface FeedbackRecorded {
  feedback_id: string;
  task_id: string;
  session_id: string;
  runtime_epoch: number;
  observation_cursor: string | null;
}

/**
 * `status.feedback.append`: one mark. The task, the agent's current session generation, the
 * provider, and the observation cursor are read inside this transaction, so they are what the
 * coordinator held at receipt.
 */
export function appendStatusFeedback(tx: DomainTx, args: unknown): FeedbackRecorded {
  const f = args as StatusFeedbackInput;
  const viewProblems = statusViewProblems(f?.shown_view);
  if (viewProblems.length > 0) refuse("E_INVALID_ARGUMENT", `shown is not a StatusView: ${viewProblems.join("; ")}`);
  const problems = armsProblems(f.arms);
  if (problems.length > 0) refuse("E_INVALID_ARGUMENT", problems.join("; "));
  if (f.capture !== undefined && !isStatusCaptureStamp(f.capture)) return refuse("E_INVALID_ARGUMENT", "invalid internal status capture");
  const agent = tx.get("SELECT id, task_id, provider FROM agents WHERE id = ?", f.agent_id) as { id: string; task_id: string; provider: string } | undefined;
  if (agent === undefined) return refuse("E_NOT_FOUND", "no agent with that agent_id");
  if (f.capture !== undefined && (f.capture.ref?.agent_id !== agent.id || !statusCaptureMatches(tx, f.capture))) {
    // E_BUSY is an existing KSP code, outside the identity package's narrower DomainCode
    // union. Storage preserves handler codes; UsageService maps this to retryable E_BUSY.
    throw Object.assign(new Error("status capture changed before feedback committed"), { code: "E_BUSY" });
  }
  if (f.capture !== undefined && (Object.keys(f.arms).length === 0 || !Object.hasOwn(f.arms, f.shown_arm))) return refuse("E_INVALID_ARGUMENT", "captured arms must include the displayed arm");
  const session = f.capture === undefined
    ? tx.get("SELECT id, epoch FROM sessions WHERE agent_id = ? ORDER BY id DESC LIMIT 1", agent.id) as { id: string; epoch: number } | undefined
    : { id: f.capture.ref.session_id, epoch: f.capture.ref.runtime_epoch };
  if (session === undefined) return refuse("E_NOT_FOUND", "the agent has no session to mark");
  const cursor = f.capture === undefined
    ? tx.get("SELECT id FROM observations WHERE agent_id = ? AND json_extract(payload_json, '$.session_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = ? ORDER BY rowid DESC LIMIT 1", agent.id, session.id, session.epoch) as { id: string } | undefined
    : f.capture.observation_cursor === null ? undefined : { id: f.capture.observation_cursor };
  tx.run(
    `INSERT INTO status_feedback (id, ts, agent_id, task_id, session_id, runtime_epoch, provider, provider_version, surface, verdict, correct,
       shown_arm, shown_view_json, arms_json, observation_cursor, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    f.id,
    f.ts,
    agent.id,
    agent.task_id,
    session.id,
    session.epoch,
    agent.provider,
    f.provider_version,
    f.surface,
    f.verdict,
    f.correct,
    f.shown_arm,
    JSON.stringify(f.shown_view),
    JSON.stringify(f.arms),
    cursor?.id ?? null,
    f.note,
  );
  return { feedback_id: f.id, task_id: agent.task_id, session_id: session.id, runtime_epoch: session.epoch, observation_cursor: cursor?.id ?? null };
}

/** Gaps between one runtime generation's consecutive observations of one source, per provider. */
const GAPS_SQL = `
  SELECT provider, source, gap FROM (
    SELECT a.provider AS provider, o.source AS source,
      o.observed_at - lag(o.observed_at) OVER (
        PARTITION BY o.agent_id, o.source, json_extract(o.payload_json, '$.session_id'), json_extract(o.payload_json, '$.runtime_epoch')
        ORDER BY o.observed_at, o.id) AS gap
    FROM observations o JOIN agents a ON a.id = o.agent_id
    WHERE o.observed_at >= ? AND o.observed_at < ? AND o.source IN ('hook', 'transcript'))
  WHERE gap IS NOT NULL`;

/**
 * `status.expiry_estimates.compute`: S2's daily job. Appends one row per provider and source
 * with at least one gap in the last `window_days` (default 7) before `now`.
 */
export function computeExpiryEstimates(tx: DomainTx, args: unknown): ExpiryEstimate[] {
  const a = (args ?? {}) as { now?: unknown; window_days?: unknown };
  const now = a.now ?? tx.now();
  const days = a.window_days ?? STATUS_LIMITS.windowDays;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(days) || (days as number) < 1) refuse("E_INVALID_ARGUMENT", "now must be Unix milliseconds and window_days a positive integer");
  const window_from = (now as number) - (days as number) * 86_400_000;
  const gaps = new Map<string, number[]>();
  for (const g of tx.all(GAPS_SQL, window_from, now) as { provider: string; source: string; gap: number }[]) {
    const key = JSON.stringify([g.provider, g.source]);
    const list = gaps.get(key) ?? [];
    list.push(g.gap);
    gaps.set(key, list);
  }
  const estimates: ExpiryEstimate[] = [];
  for (const [key, list] of [...gaps.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const [provider, source] = JSON.parse(key) as [string, string];
    const estimate: ExpiryEstimate = { provider, source, p95_s: p95(list)! / 1000, sample_count: list.length, computed_at: now as number, window_from };
    tx.run(
      "INSERT INTO status_expiry_estimates (provider, source, p95_s, sample_count, computed_at, window_from) VALUES (?, ?, ?, ?, ?, ?)",
      estimate.provider,
      estimate.source,
      estimate.p95_s,
      estimate.sample_count,
      estimate.computed_at,
      estimate.window_from,
    );
    estimates.push(estimate);
  }
  return estimates;
}

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "usage.append_batch": appendUsageBatch,
  "status.samples.append_batch": appendStatusSamples,
  "status.feedback.append": appendStatusFeedback,
  "status.expiry_estimates.compute": computeExpiryEstimates,
};

/** `usage.query` on the reader. A malformed query refuses with E_INVALID_ARGUMENT. */
export function usageQuery(db: DomainQueryDb, params: unknown): UsageQueryResult {
  const parsed = parseUsageQuery(params);
  if (!parsed.ok) return refuse("E_INVALID_ARGUMENT", parsed.problem);
  const { from, to } = parsed.query;
  const latest = db.all(LATEST_ROWS_SQL, from, to) as LatestRow[];
  const superseded = (db.get(SUPERSEDED_SQL, from, to) as { n: number }).n;
  return aggregateUsage(latest, parsed.query, superseded);
}

/** The newest estimate per provider and source (what the adaptive arm reads). */
export function latestExpiryEstimates(db: DomainQueryDb): ExpiryEstimate[] {
  return db.all(`
    SELECT e.* FROM status_expiry_estimates e
    WHERE e.computed_at = (SELECT max(f.computed_at) FROM status_expiry_estimates f WHERE f.provider = e.provider AND f.source = e.source)
    ORDER BY e.provider, e.source`) as ExpiryEstimate[];
}

export const queries = {
  "usage.query": usageQuery,
  // KAI-117: event-side totals per provider session in [from, to), for reconciling the transcript scan.
  "usage.session_totals": (db: DomainQueryDb, raw: unknown): EventSessionTotals[] => {
    const q = raw as { from: number; to: number };
    return db.all(EVENT_SESSION_TOTALS_SQL, q.from, q.to) as EventSessionTotals[];
  },
  // KAI-127: usage.sessions' agents, read-only; kairosd scans their transcripts off the reader.
  "usage.session_agents": (db: DomainQueryDb): SessionAgentRow[] => db.all(USAGE_SESSION_AGENTS_SQL) as SessionAgentRow[],
  "status.expiry_estimates.latest": (db: DomainQueryDb) => latestExpiryEstimates(db),
};
