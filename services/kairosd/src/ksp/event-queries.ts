// ROOT REVIEW/APPLY ONLY. Reader queries over the CURRENT append-only event schema.
// No writer, receipt or operation handler is added. Do not reuse the obsolete 0004 draft.
import { StorageError, type Query } from "@kairos/storage";
const integer = (value: unknown, min: number, max: number, name: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new StorageError("S_CONSTRAINT", `invalid ${name}`);
  return value as number;
};
const boundsSql = `SELECT COALESCE((SELECT min(seq) FROM events), h.head + 1) AS floor, h.head
  FROM (SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS head) h`;
// All bounds, matching backlog count and page rows are evaluated in ONE SQL statement.
// Page and backlog scans each have their own LIMIT; no shared unbounded matching-row materialization.
// The read worker's QueryDb has no transaction port. Separate db.get/db.all calls would race commits.
const pageSql = `WITH bounds AS (${boundsSql}),
  page AS (SELECT e.seq, e.aggregate_type, e.aggregate_id, e.type, e.schema_version, e.occurred_at, e.payload_json
    FROM events e, bounds b WHERE e.seq > ? AND e.seq <= b.head
      AND (? IS NULL OR e.type IN (SELECT value FROM json_each(?))) ORDER BY e.seq LIMIT ?),
  backlog AS (SELECT count(*) AS pending FROM (SELECT e.seq FROM events e, bounds b
    WHERE e.seq > ? AND e.seq <= b.head AND (? IS NULL OR e.type IN (SELECT value FROM json_each(?))) LIMIT ?))
 SELECT json_object('floor', b.floor, 'head', b.head, 'pending', n.pending, 'events',
   json((SELECT json_group_array(json_object('seq', seq, 'aggregate_type', aggregate_type,
     'aggregate_id', aggregate_id, 'type', type, 'schema_version', schema_version,
     'occurred_at', occurred_at, 'payload_json', payload_json)) FROM page))) AS page_json
 FROM bounds b, backlog n`;
export const queries: Record<string, Query> = {
  "events.bounds": (db) => db.get(boundsSql),
  "events.after": (db, raw) => {
    const p = (raw ?? {}) as Record<string, unknown>;
    const after = integer(p["after"], 0, Number.MAX_SAFE_INTEGER, "after");
    const limit = integer(p["limit"], 1, 500, "limit");
    const pendingLimit = integer(p["pendingLimit"], 1, 1_025, "pendingLimit");
    const types = p["types"];
    if (types !== null && (!Array.isArray(types) || types.length < 1 || types.length > 64 || types.some((type) => typeof type !== "string" || type.length === 0 || type.length > 128))) throw new StorageError("S_CONSTRAINT", "invalid types");
    const filter = types === null ? null : JSON.stringify(types);
    const row = db.get(pageSql, after, filter, filter, limit, after, filter, filter, pendingLimit) as { page_json: string };
    return JSON.parse(row.page_json) as unknown;
  },
};
