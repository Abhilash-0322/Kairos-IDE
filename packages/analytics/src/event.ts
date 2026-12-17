// M10 section 5: the usage event. `usage.record` takes a UsageEventInput (the event without
// estimated_input_tokens); the service computes the estimate and stores a UsageRow.
// Rule 3: prompt contents never enter analytics. The input type has no text field, unknown
// fields are refused, and component_detail holds only short scalar values.
import { ESTIMATE_METHOD, characters, estimateTokens } from "./estimate.js";

export interface UsageEventInput {
  id: string;
  revision?: number;
  /** ISO 8601 or Unix milliseconds. */
  ts: string | number;
  source: string;
  component: string;
  provider?: string | null;
  model?: string | null;
  task_id?: string | null;
  run_id?: string | null;
  scope?: string | null;
  characters: number;
  estimate_method?: typeof ESTIMATE_METHOD;
  actual_input_tokens?: number | null;
  actual_output_tokens?: number | null;
  actual_total_tokens?: number | null;
  cached_input_tokens?: number | null;
  component_detail?: Record<string, DetailValue> | null;
}

export type DetailValue = string | number | boolean | null;

/** One usage_events row, as stored (M5 section 4.2). */
export interface UsageRow {
  id: string;
  revision: number;
  ts: number;
  source: string;
  component: string;
  provider: string | null;
  model: string | null;
  task_id: string | null;
  run_id: string | null;
  scope: string | null;
  characters: number;
  estimated_input_tokens: number;
  estimate_method: typeof ESTIMATE_METHOD;
  actual_input_tokens: number | null;
  actual_output_tokens: number | null;
  actual_total_tokens: number | null;
  cached_input_tokens: number | null;
  component_detail_json: string | null;
}

export const USAGE_COLUMNS = [
  "id",
  "revision",
  "ts",
  "source",
  "component",
  "provider",
  "model",
  "task_id",
  "run_id",
  "scope",
  "characters",
  "estimated_input_tokens",
  "estimate_method",
  "actual_input_tokens",
  "actual_output_tokens",
  "actual_total_tokens",
  "cached_input_tokens",
  "component_detail_json",
] as const satisfies readonly (keyof UsageRow)[];

/** Limits on component_detail, so it can carry numbers and labels but never a prompt. */
export const DETAIL_LIMITS = { keys: 32, keyLength: 64, stringLength: 128, jsonBytes: 2048 } as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** True when `value` is a provider or model name usage_events accepts. */
export const isUsageName = (value: unknown): value is string => typeof value === "string" && NAME.test(value);
const DETAIL_KEY = /^[a-z][a-z0-9_]{0,63}$/;

const INPUT_FIELDS = new Set<string>([
  "id",
  "revision",
  "ts",
  "source",
  "component",
  "provider",
  "model",
  "task_id",
  "run_id",
  "scope",
  "characters",
  "estimate_method",
  "actual_input_tokens",
  "actual_output_tokens",
  "actual_total_tokens",
  "cached_input_tokens",
  "component_detail",
]);

export type Normalized = { ok: true; row: UsageRow } | { ok: false; problems: string[] };

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function detailProblems(detail: unknown): string[] {
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) return ["component_detail must be an object or null"];
  const entries = Object.entries(detail);
  const problems: string[] = [];
  if (entries.length > DETAIL_LIMITS.keys) problems.push(`component_detail has more than ${DETAIL_LIMITS.keys} keys`);
  for (const [key, value] of entries) {
    if (!DETAIL_KEY.test(key)) problems.push(`component_detail key ${JSON.stringify(key.slice(0, DETAIL_LIMITS.keyLength))} is not a snake_case label`);
    const ok =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && characters(value) <= DETAIL_LIMITS.stringLength && !/[\n\r]/.test(value));
    if (!ok) problems.push(`component_detail.${key} must be a number, boolean, null, or a one-line string of at most ${DETAIL_LIMITS.stringLength} characters`);
  }
  if (problems.length === 0 && Buffer.byteLength(JSON.stringify(detail)) > DETAIL_LIMITS.jsonBytes) problems.push(`component_detail is over ${DETAIL_LIMITS.jsonBytes} bytes`);
  return problems;
}

function optional(input: Record<string, unknown>, field: string, pattern: RegExp, problems: string[]): string | null {
  const value = input[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !pattern.test(value)) {
    problems.push(`${field} must be null or match ${pattern}`);
    return null;
  }
  return value;
}

function count(input: Record<string, unknown>, field: string, problems: string[]): number | null {
  const value = input[field];
  if (value === undefined || value === null) return null;
  if (!isCount(value)) {
    problems.push(`${field} must be null or a non-negative integer`);
    return null;
  }
  return value;
}

/** Validates a `usage.record` body and computes its estimate. Never throws. */
export function normalizeUsageEvent(input: unknown): Normalized {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, problems: ["not an object"] };
  const e = input as Record<string, unknown>;
  const problems: string[] = [];
  for (const field of Object.keys(e)) {
    if (field === "estimated_input_tokens") problems.push("estimated_input_tokens is computed by the service (M10 section 7)");
    else if (!INPUT_FIELDS.has(field)) problems.push(`unknown field ${field.slice(0, 64)}`);
  }
  if (typeof e["id"] !== "string" || !ID.test(e["id"])) problems.push(`id must match ${ID}`);
  const revision = e["revision"] ?? 1;
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) problems.push("revision must be an integer of at least 1");
  let ts = Number.NaN;
  if (typeof e["ts"] === "number") ts = e["ts"];
  else if (typeof e["ts"] === "string") ts = Date.parse(e["ts"]);
  if (!Number.isSafeInteger(ts) || ts < 0) problems.push("ts must be an ISO 8601 time or Unix milliseconds");
  for (const field of ["source", "component"]) {
    if (typeof e[field] !== "string" || !LABEL.test(e[field])) problems.push(`${field} must match ${LABEL}`);
  }
  if (!isCount(e["characters"])) problems.push("characters must be a non-negative integer");
  if (e["estimate_method"] !== undefined && e["estimate_method"] !== ESTIMATE_METHOD) problems.push(`estimate_method must be ${ESTIMATE_METHOD}`);
  const provider = optional(e, "provider", NAME, problems);
  const model = optional(e, "model", NAME, problems);
  const task_id = optional(e, "task_id", ID, problems);
  const run_id = optional(e, "run_id", ID, problems);
  const scope = optional(e, "scope", LABEL, problems);
  const actual_input_tokens = count(e, "actual_input_tokens", problems);
  const actual_output_tokens = count(e, "actual_output_tokens", problems);
  const actual_total_tokens = count(e, "actual_total_tokens", problems);
  const cached_input_tokens = count(e, "cached_input_tokens", problems);
  const detail = e["component_detail"];
  if (detail !== undefined && detail !== null) problems.push(...detailProblems(detail));
  if (problems.length > 0) return { ok: false, problems };
  const chars = e["characters"] as number;
  return {
    ok: true,
    row: {
      id: e["id"] as string,
      revision: revision as number,
      ts,
      source: e["source"] as string,
      component: e["component"] as string,
      provider,
      model,
      task_id,
      run_id,
      scope,
      characters: chars,
      estimated_input_tokens: estimateTokens(chars),
      estimate_method: ESTIMATE_METHOD,
      actual_input_tokens,
      actual_output_tokens,
      actual_total_tokens,
      cached_input_tokens,
      component_detail_json: detail === undefined || detail === null ? null : JSON.stringify(detail),
    },
  };
}

export interface ScopedContextLaunch {
  id: string;
  ts: number;
  task_id: string;
  run_id: string;
  provider: string | null;
  model: string | null;
  /** The scoped-data block placed into the launch prompt. Only its length is kept. */
  scopedBlock: string;
  x_tokens: number;
  cap_tokens: number;
  selected_facts: number;
  excluded_facts: number;
}

/**
 * M10 section 5 rule 4 and section 8: the one `scoped_context` event every launch records.
 * The block's text is measured here and dropped; only its length and the estimate leave.
 */
export function scopedContextEvent(launch: ScopedContextLaunch): UsageEventInput {
  return {
    id: launch.id,
    ts: launch.ts,
    source: "kairosd",
    component: "scoped_context",
    provider: launch.provider,
    model: launch.model,
    task_id: launch.task_id,
    run_id: launch.run_id,
    scope: null,
    characters: characters(launch.scopedBlock),
    component_detail: {
      x_tokens: launch.x_tokens,
      cap_tokens: launch.cap_tokens,
      selected_facts: launch.selected_facts,
      excluded_facts: launch.excluded_facts,
    },
  };
}

export interface LaunchPrompt {
  id: string;
  ts: number;
  task_id: string;
  run_id: string;
  provider: string | null;
  model: string | null;
  /** The whole launch prompt Kairos sends. Only its length is kept. */
  prompt: string;
}

/** The launch-time chars/4 estimate of the whole prompt (`agent_launch`); provider counts arrive later. */
export function launchPromptEvent(launch: LaunchPrompt): UsageEventInput {
  return {
    id: launch.id,
    ts: launch.ts,
    source: "kairosd",
    component: "agent_launch",
    provider: launch.provider,
    model: launch.model,
    task_id: launch.task_id,
    run_id: launch.run_id,
    scope: null,
    characters: characters(launch.prompt),
  };
}

/** Numeric producer boundary: this measures Kairos-provided input, not a provider's hidden prompt. */
export interface CountedLaunchPrompt extends Omit<LaunchPrompt, "prompt"> {
  prompt_characters: number;
}

/** No text or text digest crosses the automatic launch analytics port. */
export function countedLaunchPromptEvent(launch: CountedLaunchPrompt): UsageEventInput {
  if (!isCount(launch.prompt_characters)) throw new RangeError("prompt_characters must be a non-negative safe integer");
  return {
    id: launch.id, revision: 1, ts: launch.ts, source: "kairosd", component: "agent_launch",
    provider: launch.provider, model: launch.model, task_id: launch.task_id, run_id: launch.run_id,
    scope: null, characters: launch.prompt_characters,
    component_detail: { prompt_coverage: "kairos_provided_only", whole_provider_prompt_characters: null },
  };
}

export interface CountedScopedContext extends Omit<ScopedContextLaunch, "scopedBlock" | "x_tokens" | "cap_tokens" | "selected_facts" | "excluded_facts"> {
  scoped_context_characters: number;
  context_metadata: "selector" | "selection_failed" | "disabled" | "legacy_unknown";
  x_tokens: number | null;
  cap_tokens: number | null;
  selected_facts: number | null;
  excluded_facts: number | null;
}

/** Preserve real selector counts, including zero, and honest nulls for unmeasured legacy inputs. */
export function countedScopedContextEvent(launch: CountedScopedContext): UsageEventInput {
  if (!isCount(launch.scoped_context_characters)) throw new RangeError("scoped_context_characters must be a non-negative safe integer");
  if (!["selector", "selection_failed", "disabled", "legacy_unknown"].includes(launch.context_metadata)) throw new TypeError("invalid context_metadata");
  for (const value of [launch.x_tokens, launch.cap_tokens, launch.selected_facts, launch.excluded_facts]) {
    if (value !== null && !isCount(value)) throw new RangeError("context metrics must be non-negative safe integers or null");
    if (launch.context_metadata === "selector" && value === null) throw new TypeError("a successful selector must supply its metrics");
  }
  return {
    id: launch.id, revision: 1, ts: launch.ts, source: "kairosd", component: "scoped_context",
    provider: launch.provider, model: launch.model, task_id: launch.task_id, run_id: launch.run_id,
    scope: null, characters: launch.scoped_context_characters,
    component_detail: {
      x_tokens: launch.x_tokens, cap_tokens: launch.cap_tokens, selected_facts: launch.selected_facts,
      excluded_facts: launch.excluded_facts, context_metadata: launch.context_metadata,
    },
  };
}

export interface ScopedPlacement {
  id: string;
  ts: number;
  task_id: string | null;
  scope: string;
  target_id: string;
  /** The placed fact line. Only its length is kept. */
  fact: string;
  added: boolean;
  receipt_code: string;
}

/** M10 section 5 rule 5: one placement-time event per P4 `project` stage; provider and model are null. */
export function scopedPlacementEvent(p: ScopedPlacement): UsageEventInput {
  const chars = characters(p.fact);
  return {
    id: p.id,
    ts: p.ts,
    source: "kairosd",
    component: "scoped_placement",
    provider: null,
    model: null,
    task_id: p.task_id,
    run_id: null,
    scope: p.scope,
    characters: chars,
    component_detail: {
      scope: p.scope,
      target_id: p.target_id,
      characters: chars,
      estimated_input_tokens: estimateTokens(chars),
      added: p.added,
      receipt_code: p.receipt_code,
    },
  };
}
