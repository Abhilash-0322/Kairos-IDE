// M20 section 3: attention kinds, supervision-fault reasons, the record shape, and the
// dedupe key that keeps one open record per condition. Pure: no I/O.
import type { RuntimeState } from "../states.js";

/** Section 3.1. */
export const ATTENTION_KINDS = ["waiting_input", "waiting_approval", "blocked", "completed", "failed", "requested", "runtime_fault"] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export const isAttentionKind = (value: unknown): value is AttentionKind => (ATTENTION_KINDS as readonly unknown[]).includes(value);

/** Kinds a runtime state raises on entry (section 3.1). Each resolves when the runtime leaves that state. */
export const STATE_KINDS = ["waiting_input", "waiting_approval", "blocked", "completed", "failed"] as const satisfies readonly (AttentionKind & RuntimeState)[];
export type StateKind = (typeof STATE_KINDS)[number];
export const isStateKind = (value: unknown): value is StateKind => (STATE_KINDS as readonly unknown[]).includes(value);

/** Section 3.4 rule 4 applies to these: re-entry within the debounce reopens the cleared record. */
export const DEBOUNCED_KINDS: readonly AttentionKind[] = ["waiting_input", "waiting_approval", "blocked"];

/** Section 3.2: each supervision fault and its scope. */
export const FAULT_SCOPES = {
  launch_failed: "agent",
  runtime_lost: "agent",
  epoch_mismatch: "agent",
  identity_conflict: "agent",
  live_after_end: "agent",
  host_unresponsive: "host",
  unmanaged: "host",
} as const;
export type FaultReason = keyof typeof FAULT_SCOPES;
export const isFaultReason = (value: unknown): value is FaultReason => typeof value === "string" && Object.hasOwn(FAULT_SCOPES, value);

/** Section 4: `attention.set` `op: "raise"` reasons. The first four carry a runtime state. */
export const RAISE_REASONS = ["question", "approval", "blocked", "failed", "incomplete", "interrupted", "other"] as const;
export type RaiseReason = (typeof RAISE_REASONS)[number];
export const isRaiseReason = (value: unknown): value is RaiseReason => (RAISE_REASONS as readonly unknown[]).includes(value);
/** The states an attention.set reason may carry: never `completed`, which needs a verified completion (M8 section 9). */
export type StatefulKind = Exclude<StateKind, "completed">;
export const STATEFUL_REASONS: Readonly<Partial<Record<RaiseReason, StatefulKind>>> = {
  question: "waiting_input",
  approval: "waiting_approval",
  blocked: "blocked",
  failed: "failed",
};

/**
 * KAI-156: `kairos notify` raises kind `requested` with this reason. Old clients read it as an
 * ordinary attention request; current ones show its notice (title, body, attached Markdown file).
 */
export const NOTICE_REASON = "notify";
export const NOTICE_TITLE_MAX = 200;
export const NOTICE_BODY_MAX = 4000;
/** The attached file's bytes travel in one KSP control frame (max_control_body 262,144). */
export const NOTICE_FILE_MAX_BYTES = 196_608;
export const NOTICE_FILE_NAME_MAX = 120;

/** KAI-156: a notice's attached Markdown file, copied into the task folder (`path` is relative to it). */
export interface AttentionNoticeFile {
  name: string;
  path: string;
  bytes: number;
  sha256: string;
  /** Where the caller read it, for the record only; the app opens `path`. */
  source_path: string;
}
export interface AttentionNotice {
  title: string;
  body: string;
  file: AttentionNoticeFile | null;
  /** KAI-231: per-notice auto-clear delay in minutes (`null` = never auto-clear, `undefined` = Settings default). */
  auto_clear_minutes?: number | null;
  /** KAI-231: ISO timestamp when the user first viewed this notice (clicked the task or opened its file). */
  viewed_at?: string | null;
  /** KAI-231: when true, auto-clear from `raised_at` even if the user has not clicked the task yet. */
  clear_unseen?: boolean;
}
export const isNoticeRecord = (record: { kind?: unknown; reason?: unknown }): boolean => record.kind === "requested" && record.reason === NOTICE_REASON;

/** Section 3.5 `source`. `coordinator` marks Kairos's own supervision facts. */
export const ATTENTION_SOURCES = ["hook", "transcript", "process", "coordinator"] as const;
export type AttentionSource = (typeof ATTENTION_SOURCES)[number];

export const RESOLUTIONS = ["cleared", "acknowledged", "superseded"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

/** Section 8 limits, `[Proposed]`. */
export const SUMMARY_MAX_CHARS = 200;
export const SUMMARY_TRUNCATION_MARKER = "…";
export const REENTRY_DEBOUNCE_MS = 10_000;

/** Kinds a user acknowledgment resolves (section 4). Waiting and blocked stay open until the state changes. */
export const ACK_RESOLVES: readonly AttentionKind[] = ["completed", "failed", "requested", "runtime_fault"];

/** Section 3.5, verbatim. Times are ISO 8601 strings; the table stores Unix milliseconds. */
/** KAI-156: `task` is a notice sent outside any agent session; it names a task and no agent. */
export type AttentionScope = "agent" | "host" | "task";

export interface AttentionRecord {
  attention_id: string;
  scope: AttentionScope;
  agent_id: string | null;
  task_id: string | null;
  session_id: string | null;
  host_session_id: string | null;
  runtime_id: string | null;
  kind: AttentionKind;
  reason: string | null;
  dedupe_key: string;
  summary: string;
  raise_count: number;
  updated_at: string;
  source: AttentionSource;
  channel: string;
  raised_at: string;
  observed_at: string;
  status_event_seq: number;
  completion_id: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  resolution: Resolution | null;
  /** KAI-156: present only on a `kairos notify` record. */
  notice?: AttentionNotice;
}

/** The `attention` row (M5 section 4.2). */
export interface AttentionRow {
  id: string;
  scope: string;
  agent_id: string | null;
  task_id: string | null;
  session_id: string | null;
  runtime_id: string | null;
  kind: string;
  reason: string | null;
  host_session_id: string | null;
  dedupe_key: string;
  raise_count: number;
  summary: string;
  source: string;
  channel: string;
  raised_at: number;
  observed_at: number | null;
  status_event_seq: number;
  completion_id: string | null;
  acknowledged_at: number | null;
  resolved_at: number | null;
  resolution: string | null;
  updated_at: number;
  /** KAI-156, migration attention-notice: the notice as JSON; null on every other record (absent before it). */
  notice_json?: string | null;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));
const msOrNull = (text: string | null): number | null => (text === null ? null : Date.parse(text));

export function recordFromRow(row: AttentionRow): AttentionRecord {
  return {
    attention_id: row.id,
    scope: row.scope as AttentionRecord["scope"],
    agent_id: row.agent_id,
    task_id: row.task_id,
    session_id: row.session_id,
    host_session_id: row.host_session_id,
    runtime_id: row.runtime_id,
    kind: row.kind as AttentionKind,
    reason: row.reason,
    dedupe_key: row.dedupe_key,
    summary: row.summary,
    raise_count: row.raise_count,
    updated_at: iso(row.updated_at),
    source: row.source as AttentionSource,
    channel: row.channel,
    raised_at: iso(row.raised_at),
    observed_at: iso(row.observed_at ?? row.raised_at),
    status_event_seq: row.status_event_seq,
    completion_id: row.completion_id,
    acknowledged_at: isoOrNull(row.acknowledged_at),
    resolved_at: isoOrNull(row.resolved_at),
    resolution: row.resolution as Resolution | null,
    ...(row.notice_json == null ? {} : { notice: JSON.parse(row.notice_json) as AttentionNotice }),
  };
}

export function rowFromRecord(record: AttentionRecord): AttentionRow {
  return {
    id: record.attention_id,
    scope: record.scope,
    agent_id: record.agent_id,
    task_id: record.task_id,
    session_id: record.session_id,
    runtime_id: record.runtime_id,
    kind: record.kind,
    reason: record.reason,
    host_session_id: record.host_session_id,
    dedupe_key: record.dedupe_key,
    raise_count: record.raise_count,
    summary: record.summary,
    source: record.source,
    channel: record.channel,
    raised_at: Date.parse(record.raised_at),
    observed_at: Date.parse(record.observed_at),
    status_event_seq: record.status_event_seq,
    completion_id: record.completion_id,
    acknowledged_at: msOrNull(record.acknowledged_at),
    resolved_at: msOrNull(record.resolved_at),
    resolution: record.resolution,
    updated_at: Date.parse(record.updated_at),
    notice_json: record.notice === undefined ? null : JSON.stringify(record.notice),
  };
}

/** Section 3.4 rule 1. Never null, so the partial unique index cannot let a duplicate through. */
export function dedupeKey(input: {
  scope: AttentionScope;
  agent_id: string | null;
  task_id?: string | null;
  kind: AttentionKind;
  reason: string | null;
  session_id: string | null;
  host_session_id: string | null;
}): string {
  if (input.scope === "host") {
    if (input.reason === "unmanaged") return `host:unmanaged:${input.host_session_id}`;
    return `host:${input.reason}`;
  }
  if (input.scope === "task") return `task:${input.task_id ?? "none"}:${input.kind}:${input.reason}`;
  if (input.kind === "runtime_fault") {
    const base = `agent:${input.agent_id}:runtime_fault:${input.reason}`;
    return input.reason === "live_after_end" ? `${base}:${input.session_id}` : base;
  }
  return `agent:${input.agent_id}:${input.kind}`;
}

/**
 * Section 8: at most 200 characters, longer truncated with a marker. Counted in code points,
 * as SQLite's length() counts them, so the table's CHECK always holds.
 */
export function normalizeSummary(summary: string): string {
  const points = Array.from(summary);
  if (points.length <= SUMMARY_MAX_CHARS) return summary;
  return points.slice(0, SUMMARY_MAX_CHARS - 1).join("") + SUMMARY_TRUNCATION_MARKER;
}

/**
 * KAI-105: the summary of a `waiting_input` record whose wait reason the status engine resolved
 * (M8 section 8.5), so the record says idle or question rather than "Waiting for input".
 */
export function waitSummary(reason: unknown): string | null {
  return reason === "turn_end" ? "Idle, ready for the next prompt" : reason === "question" ? "Asked a question" : null;
}

/** Kairos-authored summaries for records no agent wrote (state entries and supervision faults). */
export function defaultSummary(kind: AttentionKind, reason: string | null): string {
  switch (kind) {
    case "waiting_input":
      return "Waiting for input";
    case "waiting_approval":
      return "Waiting for approval";
    case "blocked":
      return "Blocked";
    case "completed":
      return "Completed with evidence";
    case "failed":
      return "Failed";
    case "requested":
      return "Attention requested";
    case "runtime_fault":
      return `Runtime fault: ${reason ?? "unknown"}`;
  }
}
