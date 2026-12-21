// KAI-127 lane 3: the desktop's side of kairosd's token analytics (M10 section 7), for Settings ›
// General › Diagnostics › Token analytics. Two read-only requests, as the KAI-127 analytics
// contract (launch/analytics-api.md) defines them:
// - `usage.query`, whose `group_by` gains `source` and `component` in the KAI-127 kairosd. An
//   older kairosd refuses those with E_INVALID_ARGUMENT.
// - `usage.sessions`, new: per-agent usage from the providers' own transcripts. An older kairosd
//   answers E_UNKNOWN_TYPE; a desktop whose relay does not allow the request answers E_IPC_DENIED.
// The response types are defined here rather than taken from generated KSP types, so the page
// builds before lane 4's schema lands. Every field is read defensively: a missing or malformed
// value reads as zero or null, never as an exception.
import type { KairosBridge } from "../bridge.js";

export type UsageDimension = "task" | "project" | "provider" | "model" | "day" | "source" | "component";

export interface UsageQueryBody {
  group_by: UsageDimension[];
  /** ISO 8601 or Unix ms, inclusive. */
  from: string | number;
  /** ISO 8601 or Unix ms, exclusive. */
  to: string | number;
  filter?: { task_id?: string; project_id?: string; provider?: string; model?: string; component?: string; source?: string };
}

/** One `usage.query` row (M10 section 7). Estimated and reported columns never mix. */
export interface UsageAggregate {
  key: Record<string, string>;
  estimated_input_tokens: number;
  reported_input_tokens: number | null;
  reported_output_tokens: number | null;
  reported_total_tokens: number | null;
  cached_input_tokens: number | null;
  runs: number;
  estimated_only_runs: number;
}

export interface UsageQueryResult {
  rows: UsageAggregate[];
  data_quality: string[];
}

export interface UsageTokenCounts {
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

export interface UsageDayCounts extends UsageTokenCounts {
  turns: number;
}

/** One agent's usage from its provider transcript (`usage.sessions`). */
export interface UsageSession {
  agent_id: string;
  task_id: string | null;
  task_key: string | null;
  title: string | null;
  provider: string;
  provider_session_id: string;
  turns: number;
  first_context_tokens: number;
  peak_context_tokens: number;
  context_window: number;
  totals: UsageTokenCounts;
  /** "YYYY-MM-DD" in the request's time zone. */
  days: Record<string, UsageDayCounts>;
}

export interface UsageSessionsResult {
  sessions: UsageSession[];
  files_read: number;
  files_skipped: number;
  bytes_read: number;
  data_quality: string[];
  next_cursor: string | null;
}

export interface UsageSessionsBody {
  from: string | number;
  to: string | number;
  time_zone?: string;
  cursor?: string | null;
  limit?: number;
}

/** The KSP error code on a bridge failure, or null. */
export function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") return (error as { code: string }).code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b(E_[A-Z_]+)\b/.exec(message)?.[1] ?? null;
}

/**
 * The request does not exist on this kairosd (E_UNKNOWN_TYPE), or this desktop's relay does not
 * allow it (E_IPC_DENIED). Either way the page shows a note, not an error.
 */
export const isUnavailable = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === "E_UNKNOWN_TYPE" || code === "E_IPC_DENIED";
};

/** kairosd refused the body: an older `usage.query` refusing `source` or `component`. */
export const isRefused = (error: unknown): boolean => errorCode(error) === "E_INVALID_ARGUMENT";

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
const countOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null);
const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const notes = (value: unknown): string[] => (Array.isArray(value) ? value.filter((n): n is string => typeof n === "string") : []);

function parseAggregate(value: unknown): UsageAggregate | null {
  const row = record(value);
  const key = record(row?.["key"]);
  if (row === null || key === null) return null;
  return {
    key: Object.fromEntries(Object.entries(key).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    estimated_input_tokens: count(row["estimated_input_tokens"]),
    reported_input_tokens: countOrNull(row["reported_input_tokens"]),
    reported_output_tokens: countOrNull(row["reported_output_tokens"]),
    reported_total_tokens: countOrNull(row["reported_total_tokens"]),
    cached_input_tokens: countOrNull(row["cached_input_tokens"]),
    runs: count(row["runs"]),
    estimated_only_runs: count(row["estimated_only_runs"]),
  };
}

export function parseUsageQuery(body: unknown): UsageQueryResult {
  const b = record(body);
  const rows = Array.isArray(b?.["rows"]) ? (b["rows"] as unknown[]).map(parseAggregate).filter((r): r is UsageAggregate => r !== null) : [];
  return { rows, data_quality: notes(b?.["data_quality"]) };
}

function parseCounts(value: unknown): UsageTokenCounts {
  const c = record(value);
  return { uncached_input: count(c?.["uncached_input"]), cache_read: count(c?.["cache_read"]), cache_write: count(c?.["cache_write"]), output: count(c?.["output"]) };
}

function parseSession(value: unknown): UsageSession | null {
  const s = record(value);
  const agentId = text(s?.["agent_id"]);
  const provider = text(s?.["provider"]);
  if (s === null || agentId === null || provider === null) return null;
  const days: Record<string, UsageDayCounts> = {};
  for (const [day, raw] of Object.entries(record(s["days"]) ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    days[day] = { ...parseCounts(raw), turns: count(record(raw)?.["turns"]) };
  }
  const totals = record(s["totals"]) !== null
    ? parseCounts(s["totals"])
    : Object.values(days).reduce<UsageTokenCounts>(
      (sum, d) => ({
        uncached_input: sum.uncached_input + d.uncached_input,
        cache_read: sum.cache_read + d.cache_read,
        cache_write: sum.cache_write + d.cache_write,
        output: sum.output + d.output,
      }),
      { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 },
    );
  return {
    agent_id: agentId,
    task_id: text(s["task_id"]),
    task_key: text(s["task_key"]),
    title: text(s["title"]),
    provider,
    provider_session_id: (text(s["provider_session_id"]) ?? agentId).toLowerCase(),
    turns: count(s["turns"]),
    first_context_tokens: count(s["first_context_tokens"]),
    peak_context_tokens: count(s["peak_context_tokens"]),
    context_window: count(s["context_window"]),
    totals,
    days,
  };
}

export function parseUsageSessions(body: unknown): UsageSessionsResult {
  const b = record(body);
  const sessions = Array.isArray(b?.["sessions"]) ? (b["sessions"] as unknown[]).map(parseSession).filter((s): s is UsageSession => s !== null) : [];
  return {
    sessions,
    files_read: count(b?.["files_read"]),
    files_skipped: count(b?.["files_skipped"]),
    bytes_read: count(b?.["bytes_read"]),
    data_quality: notes(b?.["data_quality"]),
    next_cursor: text(b?.["next_cursor"]),
  };
}

export async function queryUsage(bridge: KairosBridge, body: UsageQueryBody): Promise<UsageQueryResult> {
  return parseUsageQuery(await bridge.ksp.call("usage.query", body));
}

export async function loadUsageSessions(bridge: KairosBridge, body: UsageSessionsBody): Promise<UsageSessionsResult> {
  return parseUsageSessions(await bridge.ksp.call("usage.sessions", body));
}
