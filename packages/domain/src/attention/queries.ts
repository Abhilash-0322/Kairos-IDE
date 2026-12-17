// M20 section 4 reads, on the storage reader worker's read-only connection (M5 section 5.2).
import { isId } from "../ids.js";
import type { DomainQueryDb } from "../tx.js";
import { recordFromRow, type AttentionRecord, type AttentionRow } from "./record.js";
import { agentStatusInputs } from "./snapshot.js";

type Params = Record<string, unknown>;
const paramsOf = (value: unknown): Params => (typeof value === "object" && value !== null ? (value as Params) : {});

/** Position in `attention.list`'s order: `raised_at`, then `attention_id` (section 4, P-7). */
export interface AttentionCursor {
  raised_at: number;
  attention_id: string;
}

export const attentionQueries = {
  "attention.status_inputs"(db: DomainQueryDb, raw: unknown) {
    return agentStatusInputs(db, paramsOf(raw)["agent_id"] as string);
  },
  /**
   * `attention.list` (P-7): open host-scoped records after `after`, ordered by raised_at then id.
   * Phase 1 serves only `scope: "host"` with `open: true`; kairosd refuses anything else first.
   */
  "attention.list"(db: DomainQueryDb, raw: unknown): AttentionRecord[] {
    const p = paramsOf(raw);
    if (p["scope"] !== "host" || p["open"] !== true) return [];
    const limit = typeof p["limit"] === "number" && Number.isInteger(p["limit"]) && p["limit"] > 0 ? Math.min(p["limit"], 1000) : 100;
    const after = p["after"] as AttentionCursor | null | undefined;
    const rows = (
      after === null || after === undefined
        ? db.all("SELECT * FROM attention WHERE scope = 'host' AND resolved_at IS NULL ORDER BY raised_at, id LIMIT ?", limit)
        : db.all(
            "SELECT * FROM attention WHERE scope = 'host' AND resolved_at IS NULL AND (raised_at > ? OR (raised_at = ? AND id > ?)) ORDER BY raised_at, id LIMIT ?",
            after.raised_at,
            after.raised_at,
            after.attention_id,
            limit,
          )
    ) as AttentionRow[];
    return rows.map(recordFromRow);
  },

  /** The open records of one agent, or of every agent of one task, for task.get, agent.get, and the 1.9a app. */
  "attention.open"(db: DomainQueryDb, raw: unknown): AttentionRecord[] {
    const p = paramsOf(raw);
    if (isId(p["agent_id"])) {
      return (db.all("SELECT * FROM attention WHERE agent_id = ? AND resolved_at IS NULL ORDER BY raised_at, id", p["agent_id"]) as AttentionRow[]).map(recordFromRow);
    }
    if (isId(p["task_id"])) {
      return (db.all("SELECT * FROM attention WHERE task_id = ? AND resolved_at IS NULL ORDER BY raised_at, id", p["task_id"]) as AttentionRow[]).map(recordFromRow);
    }
    return [];
  },

  /** One record by ID, open or not: a client re-reads its record on each event (section 7 rule 6). */
  "attention.get"(db: DomainQueryDb, raw: unknown): AttentionRecord | null {
    const p = paramsOf(raw);
    const row = db.get("SELECT * FROM attention WHERE id = ?", p["attention_id"]) as AttentionRow | undefined;
    return row === undefined ? null : recordFromRow(row);
  },

  /** M8 section 9: one completion record, as surfaces render it beside its evidence (section 7 rule 4). */
  "completion.get"(db: DomainQueryDb, raw: unknown): Record<string, unknown> | null {
    const p = paramsOf(raw);
    const row = db.get("SELECT * FROM completions WHERE id = ?", p["completion_id"]) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return {
      completion_id: row["id"],
      agent_id: row["agent_id"],
      session_id: row["session_id"],
      runtime_id: row["runtime_id"],
      claimed_outcome: row["claimed_outcome"],
      validation_artifacts: JSON.parse(row["validation_artifacts_json"] as string),
      remaining_risks: JSON.parse(row["remaining_risks_json"] as string),
      head_oid: row["head_oid"],
      observed: JSON.parse(row["observed_json"] as string),
      verified: row["verified"] === 1,
      failing_rules: row["failed_rules_json"] === null ? [] : JSON.parse(row["failed_rules_json"] as string),
      review_state: row["review_state"],
      created_at: new Date(row["created_at"] as number).toISOString(),
    };
  },
};
