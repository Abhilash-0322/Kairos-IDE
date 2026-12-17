// Acting on a "Needs you" item from the phone (KAI-094 lead ruling,
// 2026-11-27). There is no answer operation: M20 section 4 defines only
// `raise` (agents) and `acknowledge` (people). So:
//
// - Every item offers Open agent. An approval or question is answered in
//   the agent's terminal, which only an `operate` device can type into
//   (Take control).
// - A `respond` or `operate` device may Dismiss, which acknowledges. For
//   waiting and blocked records that only marks them seen; they stay open
//   until the agent's state changes (M20 section 4).
//
// A click mints one command_id and keeps it across retries, so a lost
// response never acknowledges twice (M15 section 6.5).
import type { AttentionRecord } from "@kairos/ksp/browser";
import type { AttentionSetAcknowledgeRequest } from "@kairos/ksp/browser";
import { attentionUnread, isProviderErrorChannel, unreadReviewRecord } from "@kairos/domain/format-status";
import { uuidv7 } from "./ids.js";

export function acknowledgeBody(record: AttentionRecord, commandId: string): AttentionSetAcknowledgeRequest {
  return { command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] as string };
}

/** Record kinds that wait on the agent's next step: Open agent leads, Dismiss only marks them seen. */
export function waitsOnAgent(record: AttentionRecord): boolean {
  return record["kind"] === "waiting_input" || record["kind"] === "waiting_approval" || record["kind"] === "blocked";
}

export const KIND_LABEL: Record<string, string> = {
  waiting_approval: "Needs approval",
  waiting_input: "Idle",
  blocked: "Blocked",
  completed: "Finished",
  failed: "Failed",
  requested: "Asked for you",
  runtime_fault: "Runtime problem",
};

/**
 * KAI-105: a record's label. A `waiting_input` record is a finished turn unless it records reason
 * `question` (an AskUserQuestion-style wait, or attention.set question). KAI-127: a finished turn
 * reads "Ready for review" until someone views it (acknowledged), then "Idle"; a block a provider
 * raised for an API error reads "Error".
 */
export function kindLabel(record: AttentionRecord): string {
  const kind = String(record["kind"]);
  if (kind === "waiting_input") {
    if (record["reason"] === "question") return "Has a question";
    return attentionUnread(record) ? "Ready for review" : "Idle";
  }
  if (kind === "blocked" && isProviderErrorChannel(record["channel"])) return "Error";
  if (kind === "requested" && record["reason"] === "notify") return "Notice"; // KAI-156: kairos notify
  return KIND_LABEL[kind] ?? kind;
}

/** KAI-127: how long the agent screen must stay open before its agent counts as viewed. */
export const VIEW_DWELL_MS = 800;

/** KAI-127: what opening an agent marks viewed: its open, unread finished turns and completions. */
export function recordsToMarkViewed(records: readonly AttentionRecord[] | null | undefined): AttentionRecord[] {
  return (records ?? []).filter((r) => typeof r["attention_id"] === "string" && unreadReviewRecord(r));
}

/** One key per record change: a record reopened later (newer updated_at) is sent again. */
export const viewKey = (record: AttentionRecord): string => `${String(record["attention_id"])}@${String(record["updated_at"] ?? "")}`;
const viewedSent = new Set<string>();

/**
 * Acknowledges each record to mark viewed, once per change. A failure frees the key, so the next
 * view tries again; nothing retries on a timer beyond acknowledge's own bounded retries.
 */
export function markViewed(call: (type: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>, records: readonly AttentionRecord[] | null | undefined): number {
  let sent = 0;
  for (const record of recordsToMarkViewed(records)) {
    const key = viewKey(record);
    if (viewedSent.has(key)) continue;
    viewedSent.add(key);
    sent += 1;
    acknowledge(call, record).catch(() => viewedSent.delete(key));
  }
  return sent;
}

const RETRY_MS = 1_000;
const RETRIES = 10;

export async function acknowledge(
  call: (type: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>,
  record: AttentionRecord,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const body = acknowledgeBody(record, uuidv7());
  for (let attempt = 0; ; attempt += 1) {
    try {
      await call("attention.set", { ...body });
      return;
    } catch (error) {
      const e = error as { code?: string; retryable?: boolean };
      const again = e.retryable === true || e.code === "E_IN_PROGRESS" || e.code === "E_DISCONNECTED";
      if (!again || attempt >= RETRIES) throw error;
      await sleep(RETRY_MS);
    }
  }
}
