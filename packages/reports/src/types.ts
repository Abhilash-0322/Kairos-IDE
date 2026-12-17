// M11 section 2 and 8: report kinds, scopes, runs, schedules, and request validation.
// Validation throws ReportInputError; kairosd maps it to E_INVALID_ARGUMENT.

export const REPORT_KINDS = ["token_usage", "performance", "user", "latency"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const SCOPE_TYPES = ["all", "project", "task"] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];
export const REPORT_PHASES = ["running", "completed", "failed", "interrupted"] as const;
export type ReportPhase = (typeof REPORT_PHASES)[number];
export type ReportTrigger = "on_demand" | "scheduled";
export type Cadence = "daily" | "weekly";

/** M11 section 4: at most this many runs generate at once; others wait as `queued`. */
export const MAX_CONCURRENT_RUNS = 2;
export const MESSAGE_MAX = 500;
export const ERROR_MAX = 4000;
/** The longest period a report may cover. */
export const MAX_PERIOD_MS = 366 * 86_400_000;

export interface ReportScope {
  type: ScopeType;
  /** A project or task id; null for `all`. */
  id: string | null;
}

export interface ReportPeriod {
  /** Inclusive, Unix ms. */
  from: number;
  /** Exclusive, Unix ms. */
  to: number;
}

/** The `reports` row as storage holds it. */
export interface ReportRow {
  id: string;
  kind: ReportKind;
  scope_type: ScopeType;
  scope_id: string | null;
  period_from: number | null;
  period_to: number | null;
  params_json: string;
  trigger: ReportTrigger;
  schedule_id: string | null;
  phase: ReportPhase;
  message: string;
  error: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  artifact_path: string | null;
  artifact_sha256: string | null;
  artifact_bytes: number | null;
  data_sha256: string | null;
  provenance_json: string | null;
  viewed_at: number | null;
  revision: number;
}

/** The wire form of a run (reports.schema.json ReportRun). */
export interface ReportRun {
  id: string;
  kind: ReportKind;
  scope: ReportScope;
  period: { from: string; to: string } | null;
  params: Record<string, unknown>;
  trigger: ReportTrigger;
  schedule_id: string | null;
  phase: ReportPhase;
  message: string;
  error: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  artifact: { path: string; sha256: string; bytes: number; data_sha256: string | null } | null;
  provenance: unknown;
  unread: boolean;
}

export interface ScheduleRow {
  id: string;
  kind: ReportKind;
  scope_type: ScopeType;
  scope_id: string | null;
  params_json: string;
  cadence: Cadence;
  at_minute: number;
  weekday: number | null;
  enabled: number;
  last_run_at: number | null;
  next_run_at: number;
  created_at: number;
  updated_at: number;
  revision: number;
}

export interface ReportSchedule {
  id: string;
  kind: ReportKind;
  scope: ReportScope;
  params: Record<string, unknown>;
  cadence: Cadence;
  at_minute: number;
  weekday: number | null;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function runOf(row: ReportRow): ReportRun {
  return {
    id: row.id,
    kind: row.kind,
    scope: { type: row.scope_type, id: row.scope_id },
    period: row.period_from === null || row.period_to === null ? null : { from: iso(row.period_from), to: iso(row.period_to) },
    params: JSON.parse(row.params_json) as Record<string, unknown>,
    trigger: row.trigger,
    schedule_id: row.schedule_id,
    phase: row.phase,
    message: row.message,
    error: row.error,
    started_at: iso(row.started_at),
    updated_at: iso(row.updated_at),
    finished_at: row.finished_at === null ? null : iso(row.finished_at),
    artifact:
      row.artifact_path === null || row.artifact_sha256 === null
        ? null
        : { path: row.artifact_path, sha256: row.artifact_sha256, bytes: row.artifact_bytes ?? 0, data_sha256: row.data_sha256 },
    provenance: row.provenance_json === null ? null : (JSON.parse(row.provenance_json) as unknown),
    unread: row.phase === "completed" && row.viewed_at === null,
  };
}

export function scheduleOf(row: ScheduleRow): ReportSchedule {
  return {
    id: row.id,
    kind: row.kind,
    scope: { type: row.scope_type, id: row.scope_id },
    params: JSON.parse(row.params_json) as Record<string, unknown>,
    cadence: row.cadence,
    at_minute: row.at_minute,
    weekday: row.weekday,
    enabled: row.enabled === 1,
    last_run_at: row.last_run_at === null ? null : iso(row.last_run_at),
    next_run_at: iso(row.next_run_at),
  };
}

export class ReportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportInputError";
  }
}

const bad = (message: string): never => {
  throw new ReportInputError(message);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

function instant(v: unknown, field: string): number {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return bad(`${field} must be an ISO 8601 time or Unix milliseconds`);
}

export function parseKind(v: unknown): ReportKind {
  return (REPORT_KINDS as readonly unknown[]).includes(v) ? (v as ReportKind) : bad(`kind must be one of ${REPORT_KINDS.join(", ")}`);
}

export function parseScope(v: unknown): ReportScope {
  if (v === undefined || v === null) return { type: "all", id: null };
  if (typeof v !== "object" || Array.isArray(v)) return bad("scope must be an object");
  const s = v as Record<string, unknown>;
  const type = s["type"];
  if (!(SCOPE_TYPES as readonly unknown[]).includes(type)) return bad(`scope.type must be one of ${SCOPE_TYPES.join(", ")}`);
  if (type === "all") {
    if (s["id"] !== undefined && s["id"] !== null) return bad("scope.id must be absent for scope all");
    return { type: "all", id: null };
  }
  if (!isUuid(s["id"])) return bad("scope.id must be a lowercase UUID");
  return { type: type as ScopeType, id: s["id"] as string };
}

export function parsePeriod(v: unknown, now: number): ReportPeriod {
  if (v === undefined || v === null) return { from: now - 86_400_000, to: now };
  if (typeof v !== "object" || Array.isArray(v)) return bad("period must be an object");
  const p = v as Record<string, unknown>;
  const from = instant(p["from"], "period.from");
  const to = p["to"] === undefined || p["to"] === null ? now : instant(p["to"], "period.to");
  if (from > to) bad("period.from must not be after period.to");
  if (to - from > MAX_PERIOD_MS) bad("period may cover at most 366 days");
  return { from, to };
}

const PARAM_KEY = /^[a-z][a-z0-9_]{0,31}$/;

/** Params are a small flat object of strings, numbers, and booleans (no free text reaches a report). */
export function parseParams(v: unknown): Record<string, string | number | boolean> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return bad("params must be an object");
  const out: Record<string, string | number | boolean> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 16) bad("params may hold at most 16 keys");
  for (const [key, value] of entries) {
    if (!PARAM_KEY.test(key)) bad(`params key ${key.slice(0, 40)} is not snake_case`);
    if (typeof value === "string") {
      if (value.length > 1024) bad(`params.${key} is longer than 1024 characters`);
      out[key] = value;
    } else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      out[key] = value;
    } else bad(`params.${key} must be a string, number, or boolean`);
  }
  return out;
}

export interface GenerateInput {
  kind: ReportKind;
  scope: ReportScope;
  period: ReportPeriod;
  params: Record<string, string | number | boolean>;
}

export function parseGenerate(body: Record<string, unknown>, now: number): GenerateInput {
  return { kind: parseKind(body["kind"]), scope: parseScope(body["scope"]), period: parsePeriod(body["period"], now), params: parseParams(body["params"]) };
}

export interface ScheduleInput {
  id: string | null;
  kind: ReportKind;
  scope: ReportScope;
  params: Record<string, string | number | boolean>;
  cadence: Cadence;
  at_minute: number;
  weekday: number | null;
  enabled: boolean;
}

export function parseSchedule(v: unknown): ScheduleInput {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad("schedule must be an object");
  const s = v as Record<string, unknown>;
  const id = s["id"] === undefined || s["id"] === null ? null : isUuid(s["id"]) ? (s["id"] as string) : bad("schedule.id must be a lowercase UUID");
  const cadence = s["cadence"];
  if (cadence !== "daily" && cadence !== "weekly") bad("schedule.cadence must be daily or weekly");
  const at = s["at_minute"];
  if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) > 1439) bad("schedule.at_minute must be an integer from 0 to 1439");
  const weekday = s["weekday"] === undefined || s["weekday"] === null ? null : s["weekday"];
  if (cadence === "weekly" && (!Number.isSafeInteger(weekday) || (weekday as number) < 0 || (weekday as number) > 6)) bad("schedule.weekday must be 0 (Sunday) to 6 for a weekly schedule");
  if (cadence === "daily" && weekday !== null) bad("schedule.weekday must be absent for a daily schedule");
  const enabled = s["enabled"] === undefined ? true : s["enabled"];
  if (typeof enabled !== "boolean") bad("schedule.enabled must be true or false");
  return {
    id,
    kind: parseKind(s["kind"]),
    scope: parseScope(s["scope"]),
    params: parseParams(s["params"]),
    cadence: cadence as Cadence,
    at_minute: at as number,
    weekday: weekday as number | null,
    enabled: enabled as boolean,
  };
}

export const capText = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
