// KAI-118, M20 device delivery receipts: "one notification per attention event per channel" and
// "each dispatch records a delivery receipt in the event stream (channel, event id, outcome)".
//
//   notification.claim   Appends notification.dispatched (aggregate attention) the first time a
//                        channel claims a record and answers claimed: true; every later claim of the
//                        same record and channel answers claimed: false and writes nothing. The
//                        storage writer is serial, so the check and the append are one atomic step,
//                        and the receipt is durable: an app or kairosd restart, a reconnect replay,
//                        or a second app on the same daemon never notifies twice.
//   notification.report  Appends notification.delivered with the outcome, once per claim.
//
// A wait that already cleared is not worth a banner: claiming a resolved waiting_input,
// waiting_approval, or blocked record answers claimed: false with why "cleared" and writes nothing.
// Completed and failed records still notify after they resolve, since a finished turn often
// clears a completion within a second. Neither event changes the attention row, so the projection
// (project.ts) skips them and M20-C8's rebuild is unchanged.
import { refuse } from "../errors.js";
import { isId } from "../ids.js";
import { isNotifyChannel, type NotifyChannel } from "../notifications.js";
import type { DomainTx } from "../tx.js";
import { DEBOUNCED_KINDS, type AttentionKind } from "./record.js";
import { getAttention } from "./store.js";

export const NOTIFY_OUTCOMES = ["shown", "sent", "failed"] as const;
export type NotifyOutcome = (typeof NOTIFY_OUTCOMES)[number];

export type ClaimResult = {
  attention_id: string;
  channel: NotifyChannel;
  claimed: boolean;
  /** When the claim that won was made; null when nothing was claimed (why "cleared"). */
  dispatched_at: string | null;
  why?: "already_dispatched" | "cleared";
};

const iso = (ms: number): string => new Date(ms).toISOString();

function argsOf(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  return raw as Record<string, unknown>;
}
function target(args: Record<string, unknown>): { attentionId: string; channel: NotifyChannel } {
  const attentionId = args["attention_id"];
  if (!isId(attentionId)) return refuse("E_INVALID_ARGUMENT", "attention_id must be a UUIDv7", { field: "attention_id" });
  const channel = args["channel"];
  if (!isNotifyChannel(channel)) return refuse("E_INVALID_ARGUMENT", "channel must be os, email, or imessage", { field: "channel" });
  return { attentionId, channel };
}

const RECEIPT_SQL = `SELECT seq, occurred_at FROM events
  WHERE aggregate_id = ? AND aggregate_type = 'attention' AND type = ? AND json_extract(payload_json, '$.channel') = ?
  ORDER BY seq LIMIT 1`;

export function notificationClaim(tx: DomainTx, raw: unknown): ClaimResult {
  const { attentionId, channel } = target(argsOf(raw));
  const row = getAttention(tx, attentionId) ?? refuse("E_NOT_FOUND", "no attention record with that attention_id", { attention_id: attentionId });
  const prior = tx.get(RECEIPT_SQL, attentionId, "notification.dispatched", channel) as { seq: number; occurred_at: number } | undefined;
  if (prior !== undefined) return { attention_id: attentionId, channel, claimed: false, dispatched_at: iso(prior.occurred_at), why: "already_dispatched" };
  if (row.resolved_at !== null && DEBOUNCED_KINDS.includes(row.kind as AttentionKind)) {
    return { attention_id: attentionId, channel, claimed: false, dispatched_at: null, why: "cleared" };
  }
  const now = tx.now();
  tx.appendEvent("notification.dispatched", { type: "attention", id: attentionId }, {
    attention_id: attentionId, scope: row.scope, agent_id: row.agent_id, task_id: row.task_id,
    kind: row.kind, channel, dispatched_at: iso(now), client_role: tx.commandMeta?.client_role ?? "kairosd",
  });
  return { attention_id: attentionId, channel, claimed: true, dispatched_at: iso(now) };
}

export function notificationReport(tx: DomainTx, raw: unknown): { attention_id: string; channel: NotifyChannel; recorded: boolean } {
  const args = argsOf(raw);
  const { attentionId, channel } = target(args);
  const outcome = args["outcome"];
  if (!(NOTIFY_OUTCOMES as readonly unknown[]).includes(outcome)) return refuse("E_INVALID_ARGUMENT", "outcome must be shown, sent, or failed", { field: "outcome" });
  const detail = args["detail"];
  if (detail !== undefined && detail !== null && (typeof detail !== "string" || detail.length > 300)) return refuse("E_INVALID_ARGUMENT", "detail must be at most 300 characters", { field: "detail" });
  const row = getAttention(tx, attentionId) ?? refuse("E_NOT_FOUND", "no attention record with that attention_id", { attention_id: attentionId });
  if (tx.get(RECEIPT_SQL, attentionId, "notification.dispatched", channel) === undefined) {
    return refuse("E_INVALID_ARGUMENT", "no claim for that attention_id and channel", { attention_id: attentionId, channel });
  }
  if (tx.get(RECEIPT_SQL, attentionId, "notification.delivered", channel) !== undefined) return { attention_id: attentionId, channel, recorded: false };
  tx.appendEvent("notification.delivered", { type: "attention", id: attentionId }, {
    attention_id: attentionId, scope: row.scope, agent_id: row.agent_id, task_id: row.task_id,
    channel, outcome, detail: typeof detail === "string" ? detail : null, delivered_at: iso(tx.now()),
  });
  return { attention_id: attentionId, channel, recorded: true };
}
