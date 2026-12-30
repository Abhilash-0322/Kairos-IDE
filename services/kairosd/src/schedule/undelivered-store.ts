// KAI-240: the stored side of undelivered.ts, part of the schedule handler module (store.ts), so it
// runs inside the storage workers. A resume is owed a word to its sender while `sender_told_at` is
// NULL and it expired, failed, or may or may not have arrived. A cancelled one has no row.
import { NOTICE_REASON, raiseAttention, type AttentionNotice, type DomainQueryDb, type DomainTx } from "@kairos/domain";
import { QUIET_NOTICE_CHANNEL } from "@kairos/domain/notifications";
import { SCHEDULE_TEXT } from "@kairos/domain/schedule";
import { liveSession } from "./live-session.js";

/** Longer than one delivery takes. A claimed resume older than this ended unclear: it stays claimed and is never sent again. */
export const SENDING_MS = 60_000;
/** The app's notice keeps this many messages, newest first. */
const NOTICE_LINES = 10;

export interface UndeliveredRow {
  id: string;
  task_id: string;
  /** The receiver. */
  agent_id: string;
  agent_title: string | null;
  sender_agent_id: string | null;
  sender_title: string | null;
  created_at: number;
  /** expired and failed: nothing was sent. claimed: it may have arrived. */
  state: "expired" | "failed" | "claimed";
  outcome_detail: string | null;
}
/** A sender with a live session that takes typed lines: never a shell (provider generic), which would run the line as a command. */
export interface UndeliveredSender { agent_id: string; provider: string; session_id: string; runtime_epoch: number; asking: boolean }
export interface Undelivered { rows: UndeliveredRow[]; senders: UndeliveredSender[] }

function undelivered(db: DomainQueryDb, raw: unknown): Undelivered {
  const { now } = raw as { now: number };
  const rows = db.all(
    `SELECT s.id, s.task_id, s.agent_id, a.title AS agent_title, s.sender_agent_id, f.title AS sender_title, s.created_at, s.state, s.outcome_detail
     FROM schedules s LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN agents f ON f.id = s.sender_agent_id
     WHERE s.action = 'resume' AND s.sender_told_at IS NULL
       AND (s.state IN ('expired', 'failed') OR (s.state = 'claimed' AND s.outcome_detail = ? AND s.claimed_at <= ?))
     ORDER BY s.created_at, s.id`,
    SCHEDULE_TEXT.interrupted, now - SENDING_MS,
  ) as UndeliveredRow[];
  const senders: UndeliveredSender[] = [];
  for (const id of new Set(rows.map((r) => r.sender_agent_id))) {
    const live = id === null ? null : liveSession(db, id);
    if (id === null || live === null) continue;
    const { provider } = db.get("SELECT provider FROM agents WHERE id = ?", id) as { provider: string };
    if (provider === "generic") continue;
    const asking = db.get("SELECT 1 FROM attention WHERE session_id = ? AND kind = 'waiting_input' AND reason = 'question' AND resolved_at IS NULL", live.id) !== undefined;
    senders.push({ agent_id: id, provider, session_id: live.id, runtime_epoch: live.epoch, asking });
  }
  return { rows, senders };
}

/** The agent behind a session; null when this Mac does not know it, as for a sender on another Mac (M21-C3: no mirror is read here). */
export function senderOf(db: DomainQueryDb, sessionId: string | null | undefined): string | null {
  if (sessionId == null) return null;
  return (db.get("SELECT agent_id FROM sessions WHERE id = ?", sessionId) as { agent_id: string } | undefined)?.agent_id ?? null;
}

const marks = (ids: readonly string[]): string => ids.map(() => "?").join(", ");

/** Marks messages as told at `at`; `undo` takes that same mark back, when the line was not typed after all. */
function told(tx: DomainTx, raw: unknown): { changed: number } {
  const a = raw as { ids: string[]; at: number; undo?: boolean };
  return { changed: a.undo === true
    ? tx.run(`UPDATE schedules SET sender_told_at = NULL WHERE sender_told_at = ? AND id IN (${marks(a.ids)})`, a.at, ...a.ids).changes
    : tx.run(`UPDATE schedules SET sender_told_at = ? WHERE sender_told_at IS NULL AND id IN (${marks(a.ids)})`, a.at, ...a.ids).changes };
}

/** Tells the app: one open notice per receiving task, its newest messages first, and the marks, in one transaction. */
function notice(tx: DomainTx, raw: unknown): { attention_id: string | null } {
  const a = raw as { task_id: string; ids: string[]; lines: string[]; title: string; at: number };
  if (told(tx, a).changed === 0) return { attention_id: null };
  const key = `undelivered:${a.task_id}`;
  const open = tx.get("SELECT id, scope, agent_id, raise_count, notice_json FROM attention WHERE dedupe_key = ? AND resolved_at IS NULL", key) as
    | { id: string; scope: string; agent_id: string | null; raise_count: number; notice_json: string | null } | undefined;
  const before = open?.notice_json == null ? [] : (JSON.parse(open.notice_json) as AttentionNotice).body.split("\n");
  const content: AttentionNotice = { title: a.title, body: [...[...a.lines].reverse(), ...before].slice(0, NOTICE_LINES).join("\n"), file: null };
  const summary = [...`${a.title}: ${a.lines.at(-1)}`].slice(0, 200).join("");
  if (open !== undefined) {
    // No viewed_at in `content`: what is new in it was not seen yet.
    const now = tx.now();
    tx.run("UPDATE attention SET notice_json = ?, summary = ?, raise_count = raise_count + 1, updated_at = ? WHERE id = ?", JSON.stringify(content), summary, now, open.id);
    tx.appendEvent("attention.updated", { type: "attention", id: open.id }, {
      attention_id: open.id, scope: open.scope, agent_id: open.agent_id, task_id: a.task_id, reason: NOTICE_REASON, summary, raise_count: open.raise_count + 1, notice: content, updated_at: new Date(now).toISOString(),
    });
    return { attention_id: open.id };
  }
  return { attention_id: raiseAttention(tx, {
    scope: "task", agent_id: null, task_id: a.task_id, session_id: null, host_session_id: null, runtime_id: null,
    kind: "requested", reason: NOTICE_REASON, summary, source: "coordinator", channel: QUIET_NOTICE_CHANNEL, observed_at: tx.now(),
    completion_id: null, status_event_seq: "self", when_open: "update", dedupe_key: key, notice: content,
  }).attention_id };
}

export const undeliveredHandlers = { "schedule.undelivered_told": told, "schedule.undelivered_notice": notice };
export const undeliveredQueries = {
  "schedule.undelivered": undelivered,
  "schedule.live_session": (db: DomainQueryDb, raw: unknown) => liveSession(db, (raw as { agent_id: string }).agent_id),
};
