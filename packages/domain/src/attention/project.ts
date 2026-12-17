// M20 section 2: the attention table is a projection of attention.* events. Replaying them, in
// seq order, from an empty table rebuilds it exactly (M20-C8). Section 9: when the projection and
// the events disagree, events are authoritative. Pure: the caller reads the events.
import { rowFromRecord, type AttentionRecord, type AttentionRow, type Resolution } from "./record.js";

export interface AttentionEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

const ms = (value: unknown): number => Date.parse(String(value));

/** Rows keyed by attention ID, in the table's column shape. */
export function rebuildAttention(events: readonly AttentionEvent[]): Map<string, AttentionRow> {
  const rows = new Map<string, AttentionRow>();
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const { type, payload } of sorted) {
    if (type === "attention.raised") {
      const row = rowFromRecord(payload as unknown as AttentionRecord);
      rows.set(row.id, row);
      continue;
    }
    if (type === "attention.raise_unapplied" || !type.startsWith("attention.")) continue;
    const id = String(payload["attention_id"]);
    const row = rows.get(id);
    if (row === undefined) throw new Error(`${type} names attention ${id}, which no attention.raised created`);
    switch (type) {
      case "attention.reopened":
        row.resolved_at = null;
        row.resolution = null;
        row.status_event_seq = Number(payload["status_event_seq"]);
        row.reason = (payload["reason"] as string | null) ?? null;
        row.summary = String(payload["summary"]);
        break;
      case "attention.updated":
        row.reason = (payload["reason"] as string | null) ?? null;
        row.summary = String(payload["summary"]);
        row.raise_count = Number(payload["raise_count"]);
        if (payload["notice"] !== undefined) {
          row.notice_json = payload["notice"] === null ? null : JSON.stringify(payload["notice"]);
        }
        break;
      case "attention.acknowledged":
        row.acknowledged_at = ms(payload["acknowledged_at"]);
        break;
      case "attention.resolved":
        row.resolved_at = ms(payload["resolved_at"]);
        row.resolution = payload["resolution"] as Resolution;
        break;
      default:
        throw new Error(`unknown attention event ${type}`);
    }
    row.updated_at = ms(payload["updated_at"]);
  }
  return rows;
}
