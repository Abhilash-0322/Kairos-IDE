// M20 sections 3.4 and 5: attention writes inside the caller's transaction. Every function here
// takes the DomainTx of the state change that causes it, so a record and its state change commit
// together or not at all (M20-C1). Each table change appends its attention.* event first; the
// table is a projection of those events (section 2, M20-C8).
import type { RuntimeOutcome, RuntimeSnapshot, RuntimeTrigger } from "../states.js";
import type { DomainTx } from "../tx.js";
import {
  ACK_RESOLVES,
  DEBOUNCED_KINDS,
  REENTRY_DEBOUNCE_MS,
  type AttentionKind,
  type AttentionNotice,
  type AttentionRow,
  type AttentionScope,
  type AttentionSource,
  type Resolution,
  NOTICE_REASON,
  dedupeKey,
  defaultSummary,
  isStateKind,
  normalizeSummary,
  recordFromRow,
} from "./record.js";

const iso = (ms: number): string => new Date(ms).toISOString();
const aggregate = (id: string) => ({ type: "attention", id });
const routing = (row: Pick<AttentionRow, "id" | "scope" | "agent_id" | "task_id">) => ({ attention_id: row.id, scope: row.scope, agent_id: row.agent_id, task_id: row.task_id });

export const getAttention = (tx: Pick<DomainTx, "get">, id: string): AttentionRow | undefined => tx.get("SELECT * FROM attention WHERE id = ?", id) as AttentionRow | undefined;
const openByKey = (tx: Pick<DomainTx, "get">, key: string): AttentionRow | undefined =>
  tx.get("SELECT * FROM attention WHERE dedupe_key = ? AND resolved_at IS NULL", key) as AttentionRow | undefined;

/**
 * The seq the next appended event gets. events.seq is AUTOINCREMENT and events are append-only,
 * so inside the one writer transaction it is sqlite_sequence's value plus one. appendEvent's
 * return is checked against it, so a wrong prediction aborts instead of storing a bad reference.
 */
function nextEventSeq(tx: DomainTx): number {
  const row = tx.get("SELECT seq FROM sqlite_sequence WHERE name = 'events'") as { seq: number } | undefined;
  return (row?.seq ?? 0) + 1;
}

export interface RaiseInput {
  scope: AttentionScope;
  agent_id: string | null;
  task_id: string | null;
  session_id: string | null;
  host_session_id: string | null;
  runtime_id: string | null;
  kind: AttentionKind;
  reason: string | null;
  summary: string | null;
  source: AttentionSource;
  channel: string;
  observed_at: number;
  completion_id: string | null;
  /** The event that entered the condition, or "self": this record's own attention.raised (section 3.5). */
  status_event_seq: number | "self";
  /** What a raise does when its key is already open (section 3.4 rules 5 and 7). */
  when_open: "update" | "supersede";
  /** KAI-156: a notice's own key (one record per notice) instead of section 3.4 rule 1's. */
  dedupe_key?: string;
  /** KAI-156: the `kairos notify` notice this record carries. */
  notice?: AttentionNotice | null;
}

export type RaiseOutcome = { outcome: "raised" | "reopened" | "updated"; attention_id: string; event_seq: number };

/** Section 3.4 rules 1, 4, 5, and 7: open, reopen, or update one record, and append exactly one attention event for it. */
export function raiseAttention(tx: DomainTx, input: RaiseInput): RaiseOutcome {
  const key = input.dedupe_key ?? dedupeKey(input);
  const now = tx.now();
  const summary = normalizeSummary(input.summary ?? defaultSummary(input.kind, input.reason));
  const open = openByKey(tx, key);
  if (open !== undefined) {
    if (input.when_open === "update") {
      const raiseCount = open.raise_count + 1;
      tx.run("UPDATE attention SET reason = ?, summary = ?, raise_count = ?, updated_at = ? WHERE id = ?", input.reason, summary, raiseCount, now, open.id);
      const seq = tx.appendEvent("attention.updated", aggregate(open.id), { ...routing(open), reason: input.reason, summary, raise_count: raiseCount, updated_at: iso(now) });
      return { outcome: "updated", attention_id: open.id, event_seq: seq };
    }
    resolveAttention(tx, open, "superseded");
  }

  if (DEBOUNCED_KINDS.includes(input.kind) && input.status_event_seq !== "self") {
    const recent = tx.get(
      `SELECT * FROM attention WHERE dedupe_key = ? AND resolution = 'cleared' AND resolved_at >= ? AND runtime_id IS ?
       ORDER BY resolved_at DESC LIMIT 1`,
      key,
      now - REENTRY_DEBOUNCE_MS,
      input.runtime_id,
    ) as AttentionRow | undefined;
    if (recent !== undefined) {
      tx.run(
        "UPDATE attention SET resolved_at = NULL, resolution = NULL, status_event_seq = ?, reason = ?, summary = ?, updated_at = ? WHERE id = ?",
        input.status_event_seq,
        input.reason,
        summary,
        now,
        recent.id,
      );
      const seq = tx.appendEvent("attention.reopened", aggregate(recent.id), {
        ...routing(recent),
        status_event_seq: input.status_event_seq,
        reason: input.reason,
        summary,
        updated_at: iso(now),
      });
      return { outcome: "reopened", attention_id: recent.id, event_seq: seq };
    }
  }

  const id = tx.newId();
  const predicted = input.status_event_seq === "self" ? nextEventSeq(tx) : input.status_event_seq;
  const row: AttentionRow = {
    id,
    scope: input.scope,
    agent_id: input.agent_id,
    task_id: input.task_id,
    session_id: input.session_id,
    runtime_id: input.runtime_id,
    kind: input.kind,
    reason: input.reason,
    host_session_id: input.host_session_id,
    dedupe_key: key,
    raise_count: 1,
    summary,
    source: input.source,
    channel: input.channel,
    raised_at: now,
    observed_at: input.observed_at,
    status_event_seq: predicted,
    completion_id: input.completion_id,
    acknowledged_at: null,
    resolved_at: null,
    resolution: null,
    updated_at: now,
    notice_json: input.notice == null ? null : JSON.stringify(input.notice),
  };
  // The event first: status_event_seq may name it, and the events foreign key is immediate.
  const seq = tx.appendEvent("attention.raised", aggregate(id), recordFromRow(row));
  if (input.status_event_seq === "self" && seq !== predicted) {
    throw new Error(`attention.raised got seq ${seq}, not the predicted ${predicted}`);
  }
  tx.run(
    `INSERT INTO attention (id, scope, agent_id, task_id, session_id, runtime_id, kind, reason, host_session_id, dedupe_key, raise_count,
       summary, source, channel, raised_at, observed_at, status_event_seq, completion_id, acknowledged_at, resolved_at, resolution, updated_at${row.notice_json === null ? "" : ", notice_json"})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${row.notice_json === null ? "" : ", ?"})`,
    row.id,
    row.scope,
    row.agent_id,
    row.task_id,
    row.session_id,
    row.runtime_id,
    row.kind,
    row.reason,
    row.host_session_id,
    row.dedupe_key,
    row.raise_count,
    row.summary,
    row.source,
    row.channel,
    row.raised_at,
    row.observed_at,
    row.status_event_seq,
    row.completion_id,
    row.acknowledged_at,
    row.resolved_at,
    row.resolution,
    row.updated_at,
    ...(row.notice_json === null ? [] : [row.notice_json]),
  );
  return { outcome: "raised", attention_id: id, event_seq: seq };
}

/** Resolves one open record and appends attention.resolved. */
export function resolveAttention(tx: DomainTx, row: AttentionRow, resolution: Resolution): number {
  const now = tx.now();
  tx.run("UPDATE attention SET resolved_at = ?, resolution = ?, updated_at = ? WHERE id = ? AND resolved_at IS NULL", now, resolution, now, row.id);
  return tx.appendEvent("attention.resolved", aggregate(row.id), { ...routing(row), resolution, resolved_at: iso(now), updated_at: iso(now) });
}

/** Resolves the open record under `key`, if any. */
export function resolveKey(tx: DomainTx, key: string, resolution: Resolution): string | null {
  const open = openByKey(tx, key);
  if (open === undefined) return null;
  resolveAttention(tx, open, resolution);
  return open.id;
}

/** Section 3.4 rule 7's third outcome: one event, no row change. */
export function raiseUnapplied(
  tx: DomainTx,
  input: { scope: AttentionScope; agent_id: string | null; task_id: string | null; reason: string; summary: string; why: "not_live" | "state_not_entered" },
): number {
  // No record exists, so the aggregate is a fresh ID that names no row; the payload says so.
  return tx.appendEvent("attention.raise_unapplied", aggregate(tx.newId()), {
    attention_id: null,
    scope: input.scope,
    agent_id: input.agent_id,
    task_id: input.task_id,
    reason: input.reason,
    summary: normalizeSummary(input.summary),
    why: input.why,
  });
}

/**
 * Section 4 `op: "acknowledge"`. Sets acknowledged_at once; it survives every later resolution.
 * Resolves completed, failed, requested, and runtime_fault records; waiting and blocked records
 * stay open until their state changes.
 */
export function acknowledgeAttention(tx: DomainTx, row: AttentionRow, clientRole: string): { acknowledged_at: string; resolution: Resolution | null; changed: boolean } {
  const now = tx.now();
  let changed = false;
  let acknowledgedAt = row.acknowledged_at;
  // KAI-127: an open record reopened or updated after its acknowledgment is unread again (its
  // updated_at moved past acknowledged_at), so a new acknowledgment moves acknowledged_at forward.
  // A resolved record keeps its acknowledgment (section 3.5: acknowledgment persists).
  const unreadAgain = acknowledgedAt !== null && row.resolved_at === null && row.updated_at > acknowledgedAt;
  if (acknowledgedAt === null || unreadAgain) {
    acknowledgedAt = now;
    tx.run("UPDATE attention SET acknowledged_at = ?, updated_at = ? WHERE id = ?", now, now, row.id);
    tx.appendEvent("attention.acknowledged", aggregate(row.id), { ...routing(row), acknowledged_at: iso(now), client_role: clientRole, updated_at: iso(now) });
    changed = true;
  }
  let resolution = row.resolution as Resolution | null;
  if (row.resolved_at === null && ACK_RESOLVES.includes(row.kind as AttentionKind)) {
    resolveAttention(tx, row, "acknowledged");
    resolution = "acknowledged";
    changed = true;
  }
  return { acknowledged_at: iso(acknowledgedAt), resolution, changed };
}

/** The agent-scoped fields of a record raised for one session's generation. */
export interface SessionScope {
  session_id: string;
  agent_id: string;
  task_id: string;
  runtime_id: string;
}

export interface TransitionAttention {
  session: SessionScope;
  from: RuntimeSnapshot;
  trigger: RuntimeTrigger;
  outcome: RuntimeOutcome;
  /** The event that entered the new state (session.state_changed). */
  status_event_seq: number;
  channel: string | null;
  observed_at: number | null;
  summary: string | null;
  /** The attention.set reason that carried the state (rows 6 and 9), or null. */
  reason: string | null;
  completion_id: string | null;
}

/** Records raised and resolved by one transition, for the caller's result. */
export interface TransitionAttentionResult {
  resolved: string[];
  raised: RaiseOutcome | null;
}

const signalSource = (source: string): AttentionSource => (source === "transcript" ? "transcript" : "hook");

/**
 * Section 5: the attention half of one runtime transition, in the transition's transaction.
 * Rule 3 resolves the record of the state left; rules 2 and 4 raise or reopen the one entered.
 * Process exit, silence, and heuristic observations never raise (section 3.3): rows 11 to 13
 * and 17 have no kind here, and rows 6 and 7 never fire from process or heuristic sources.
 */
export function attentionForTransition(tx: DomainTx, t: TransitionAttention): TransitionAttentionResult {
  const result: TransitionAttentionResult = { resolved: [], raised: null };
  if (!t.outcome.applied) return result;
  const left = t.from.state;
  const entered = t.outcome.to.state;
  const scope = { scope: "agent" as const, agent_id: t.session.agent_id, task_id: t.session.task_id, session_id: t.session.session_id, host_session_id: null, runtime_id: t.session.runtime_id };

  if (entered !== left && isStateKind(left)) {
    const id = resolveKey(tx, dedupeKey({ ...scope, kind: left, reason: null }), "cleared");
    if (id !== null) result.resolved.push(id);
  }

  const observedAt = t.observed_at ?? tx.now();
  if (t.outcome.attention !== null) {
    // Rows 3, 5, 14, 15: a supervision fault, raised by the coordinator on its own event.
    result.raised = raiseAttention(tx, {
      ...scope,
      kind: "runtime_fault",
      reason: t.outcome.attention,
      summary: t.summary,
      source: "coordinator",
      channel: t.channel ?? "kairosd:supervision",
      observed_at: observedAt,
      completion_id: null,
      status_event_seq: "self",
      when_open: "update",
    });
    return result;
  }
  if (entered === left) return result;

  const row = t.outcome.row;
  const trig = t.trigger;
  if (row === 6 && trig.kind === "status") {
    result.raised = raiseAttention(tx, {
      ...scope,
      kind: trig.to,
      reason: t.reason,
      summary: t.summary,
      source: signalSource(trig.source),
      channel: t.channel ?? `${trig.source}:status`,
      observed_at: observedAt,
      completion_id: null,
      status_event_seq: t.status_event_seq,
      when_open: "update",
    });
  } else if (row === 8 && t.completion_id !== null) {
    result.raised = raiseAttention(tx, {
      ...scope,
      kind: "completed",
      reason: null,
      summary: t.summary,
      source: "hook",
      channel: t.channel ?? "ksp:agent.report",
      observed_at: observedAt,
      completion_id: t.completion_id,
      status_event_seq: t.status_event_seq,
      when_open: "supersede",
    });
  } else if (row === 9 && trig.kind === "failure_reported") {
    result.raised = raiseAttention(tx, {
      ...scope,
      kind: "failed",
      reason: t.reason,
      summary: t.summary,
      source: "hook",
      channel: t.channel ?? (trig.source === "agent" ? "ksp:agent.report" : `${trig.source}:failure`),
      observed_at: observedAt,
      completion_id: null,
      status_event_seq: t.status_event_seq,
      when_open: "supersede",
    });
  }
  return result;
}

/**
 * Section 3.4 rule 6: a new runtime generation for an agent resolves every open agent-scoped
 * record of its earlier generations as superseded. Called by session.resume and by a relaunch.
 */
export function supersedeEarlierGenerations(tx: DomainTx, agentId: string, currentRuntimeId: string): string[] {
  // KAI-156: a notice (`kairos notify`) is about the task, not the runtime generation; it stays until dismissed.
  const open = tx.all(
    "SELECT * FROM attention WHERE agent_id = ? AND scope = 'agent' AND resolved_at IS NULL AND runtime_id IS NOT ? AND NOT (kind = 'requested' AND reason IS ?)",
    agentId,
    currentRuntimeId,
    NOTICE_REASON,
  ) as AttentionRow[];
  for (const row of open) resolveAttention(tx, row, "superseded");
  return open.map((r) => r.id);
}
