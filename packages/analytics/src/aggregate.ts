// M10 sections 7 and 8: `usage.query`. Aggregates per task, project, provider, model, day, source,
// and component (the last two since KAI-127, for the desktop's Token analytics page).
// Only each event's highest revision counts (section 5 rule 2). Estimated and reported values
// stay in separate columns, and every row is labeled with the estimate method, so an estimate is
// never presented as provider-reported. The accounting rules are section 4's, in accounting.ts.
import { isReported, reportedInput, reportedTotal } from "./accounting.js";
import { ESTIMATE_METHOD } from "./estimate.js";
import type { UsageRow } from "./event.js";

export const GROUP_DIMENSIONS = ["task", "project", "provider", "model", "day", "source", "component"] as const;
export type GroupDimension = (typeof GROUP_DIMENSIONS)[number];

/** The key value for an event with no task, project, provider, model, source, or component. */
export const NONE_KEY = "none";

export interface UsageQuery {
  group_by: GroupDimension[];
  /** Inclusive lower bound, Unix ms. */
  from: number;
  /** Exclusive upper bound, Unix ms. */
  to: number;
  filter: { task_id?: string; project_id?: string; provider?: string; model?: string; source?: string; component?: string };
}

export interface UsageAggregate {
  key: Record<string, string>;
  estimated_input_tokens: number;
  /** Always "chars/4": estimated_input_tokens is an estimate, never a provider count. */
  estimate_method: typeof ESTIMATE_METHOD;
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

export type QueryParse = { ok: true; query: UsageQuery } | { ok: false; problem: string };

export const FILTER_FIELDS = ["task_id", "project_id", "provider", "model", "source", "component"] as const;

/** An ISO 8601 time or Unix milliseconds, as `usage.query` and `usage.sessions` take them; null when malformed. */
export function instant(v: unknown): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** Validates a `usage.query` body. A failure maps to E_INVALID_ARGUMENT. */
export function parseUsageQuery(body: unknown): QueryParse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, problem: "the request must be an object" };
  const b = body as Record<string, unknown>;
  for (const field of Object.keys(b)) {
    if (!["group_by", "from", "to", "filter"].includes(field)) return { ok: false, problem: `unknown field ${field.slice(0, 64)}` };
  }
  const groupBy = b["group_by"];
  if (!Array.isArray(groupBy) || !groupBy.every((d) => (GROUP_DIMENSIONS as readonly unknown[]).includes(d)) || new Set(groupBy).size !== groupBy.length) {
    return { ok: false, problem: `group_by must be distinct values of ${GROUP_DIMENSIONS.join(", ")}` };
  }
  const from = instant(b["from"]);
  const to = instant(b["to"]);
  if (from === null || to === null) return { ok: false, problem: "from and to must be ISO 8601 times or Unix milliseconds" };
  if (from > to) return { ok: false, problem: "from must not be after to" };
  const filter: UsageQuery["filter"] = {};
  if (b["filter"] !== undefined && b["filter"] !== null) {
    const f = b["filter"];
    if (typeof f !== "object" || Array.isArray(f)) return { ok: false, problem: "filter must be an object" };
    for (const [field, value] of Object.entries(f as Record<string, unknown>)) {
      if (!(FILTER_FIELDS as readonly string[]).includes(field)) return { ok: false, problem: `filter has unknown field ${field.slice(0, 64)}` };
      if (typeof value !== "string" || value.length === 0 || value.length > 128) return { ok: false, problem: `filter.${field} must be a non-empty string` };
      filter[field as (typeof FILTER_FIELDS)[number]] = value;
    }
  }
  return { ok: true, query: { group_by: groupBy as GroupDimension[], from, to, filter } };
}

/** A usage row with its task's project, as the latest-revision read returns it. */
export type LatestRow = UsageRow & { project_id: string | null };

/** The latest revision of every event whose latest revision falls in [from, to). */
export const LATEST_ROWS_SQL = `
  SELECT u.*, t.project_id AS project_id
  FROM usage_events u LEFT JOIN tasks t ON t.id = u.task_id
  WHERE u.revision = (SELECT max(v.revision) FROM usage_events v WHERE v.id = u.id)
    AND u.ts >= ? AND u.ts < ?
  ORDER BY u.ts, u.id`;

/** Events in [from, to) that a later revision replaced, for the data-quality notes. */
export const SUPERSEDED_SQL = `
  SELECT count(*) AS n FROM usage_events u
  WHERE u.ts >= ? AND u.ts < ? AND EXISTS (SELECT 1 FROM usage_events v WHERE v.id = u.id AND v.revision > u.revision)`;

const dimension = (row: LatestRow, d: GroupDimension): string => {
  switch (d) {
    case "task":
      return row.task_id ?? NONE_KEY;
    case "project":
      return row.project_id ?? NONE_KEY;
    case "provider":
      return row.provider ?? NONE_KEY;
    case "model":
      return row.model ?? NONE_KEY;
    case "day":
      return new Date(row.ts).toISOString().slice(0, 10);
    case "source":
      return row.source ?? NONE_KEY;
    case "component":
      return row.component ?? NONE_KEY;
  }
};

const passes = (row: LatestRow, filter: UsageQuery["filter"]): boolean =>
  (filter.task_id === undefined || row.task_id === filter.task_id) &&
  (filter.project_id === undefined || row.project_id === filter.project_id) &&
  (filter.provider === undefined || row.provider === filter.provider) &&
  (filter.model === undefined || row.model === filter.model) &&
  (filter.source === undefined || row.source === filter.source) &&
  (filter.component === undefined || row.component === filter.component);

const add = (a: number | null, b: number | null): number | null => (b === null ? a : (a ?? 0) + b);

/** Groups latest-revision rows. Pure, so the accounting vectors and fixtures test it directly. */
export function aggregateUsage(latest: readonly LatestRow[], query: UsageQuery, superseded = 0): UsageQueryResult {
  type Acc = UsageAggregate & { runReported: Map<string, boolean> };
  const groups = new Map<string, Acc>();
  let estimatedOnlyEvents = 0;
  let claudeInput = false;
  let unattributed = 0;
  let considered = 0;
  let providedOnly = 0;
  for (const row of latest) {
    if (row.ts < query.from || row.ts >= query.to || !passes(row, query.filter)) continue;
    considered += 1;
    if (row.component === "agent_launch" && row.component_detail_json !== null) {
      try {
        const detail = JSON.parse(row.component_detail_json) as Record<string, unknown>;
        if (detail?.["prompt_coverage"] === "kairos_provided_only") providedOnly += 1;
      } catch {
        // A legacy malformed detail cannot turn a query into an error or a coverage claim.
      }
    }
    const key: Record<string, string> = {};
    for (const d of query.group_by) key[d] = dimension(row, d);
    const id = JSON.stringify(query.group_by.map((d) => key[d]));
    let acc = groups.get(id);
    if (acc === undefined) {
      acc = {
        key,
        estimated_input_tokens: 0,
        estimate_method: ESTIMATE_METHOD,
        reported_input_tokens: null,
        reported_output_tokens: null,
        reported_total_tokens: null,
        cached_input_tokens: null,
        runs: 0,
        estimated_only_runs: 0,
        runReported: new Map(),
      };
      groups.set(id, acc);
    }
    const reported = isReported(row);
    acc.estimated_input_tokens += row.estimated_input_tokens;
    acc.reported_input_tokens = add(acc.reported_input_tokens, reportedInput(row));
    acc.reported_output_tokens = add(acc.reported_output_tokens, row.actual_output_tokens);
    acc.reported_total_tokens = add(acc.reported_total_tokens, reportedTotal(row));
    acc.cached_input_tokens = add(acc.cached_input_tokens, row.cached_input_tokens);
    const run = row.run_id ?? `event:${row.id}`;
    acc.runReported.set(run, (acc.runReported.get(run) ?? false) || reported);
    if (!reported) estimatedOnlyEvents += 1;
    if (row.provider === "claude" && row.actual_input_tokens !== null) claudeInput = true;
    if (row.task_id === null) unattributed += 1;
  }
  const rows: UsageAggregate[] = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, { runReported, ...acc }]) => ({
      ...acc,
      runs: runReported.size,
      estimated_only_runs: [...runReported.values()].filter((r) => !r).length,
    }));
  const notes = [`estimated_input_tokens are ${ESTIMATE_METHOD} estimates, never provider counts; reported_* columns hold provider counts only`];
  if (estimatedOnlyEvents > 0) notes.push(`${estimatedOnlyEvents} of ${considered} events carry only a ${ESTIMATE_METHOD} estimate`);
  if (claudeInput) notes.push("claude reported_input_tokens include cached tokens, which Claude reports outside input_tokens (M10 section 4)");
  if (unattributed > 0) notes.push(`${unattributed} events have no task (placement or benchmark rows); they group under "${NONE_KEY}"`);
  if (superseded > 0) notes.push(`${superseded} superseded revisions were excluded; the highest revision of each event counts`);
  if (providedOnly > 0) notes.push(`${providedOnly} launch events measure Kairos-provided input only; whole-provider/system/history prompt lengths are unknown`);
  return { rows, data_quality: notes };
}
