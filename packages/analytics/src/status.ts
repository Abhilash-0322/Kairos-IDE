// The status-marker streams (AP-D5-6, approved 2026-11-15; KAI-028 evidence
// status-marker-experiments.md). M10 owns three append-only records:
// - status_feedback: the user's "Status wrong?" and "Status is right" labels (section 3.3);
// - status_samples: every arm's (state, source, activity, stale, corroboration) tuple, written
//   when any arm's tuple changes (section 3.1 "Recording");
// - status_expiry_estimates: S2's daily p95 gap per provider and source (section 4 S2).
// Privacy: none holds terminal output, prompt, or transcript text; `note` holds only what the
// user typed, at most 280 characters (section 3.3).
import { isId, isRuntimeState, isStatusSource, statusViewProblems, type RuntimeState, type StatusCaptureRef, type StatusCaptureStamp, type StatusView } from "@kairos/domain";
import { isUsageName } from "./event.js";
import { characters } from "./estimate.js";
import { TELEMETRY_LIMITS } from "./recorder.js";

export const STATUS_LIMITS = { arms: 4, noteCharacters: 280, coldStartGaps: 200, adaptiveMinS: 60, adaptiveMaxS: 900, windowDays: 7 } as const;
export const SURFACES = ["header", "sidebar", "cli"] as const;
export type Surface = (typeof SURFACES)[number];
export type Verdict = "wrong" | "right";
export type CorrectState = RuntimeState | "not_sure";

const ARM_ID = /^[a-z][a-z0-9-]{0,31}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Validate only canonical internal identity, never infer a status or a provider version. */
export function isStatusCaptureRef(value: unknown): value is StatusCaptureRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return Object.keys(r).sort().join() === "agent_id,provider,runtime_epoch,runtime_id,session_id,task_id" &&
    [r["agent_id"], r["task_id"], r["session_id"], r["runtime_id"]].every(isId) &&
    isUsageName(r["provider"]) && Number.isSafeInteger(r["runtime_epoch"]) && (r["runtime_epoch"] as number) >= 1;
}

export function isStatusCaptureStamp(value: unknown): value is StatusCaptureStamp {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return Object.keys(s).sort().join() === "input_stamp,observation_cursor,ref,session_revision" &&
    isStatusCaptureRef(s["ref"]) && Number.isSafeInteger(s["session_revision"]) && (s["session_revision"] as number) >= 0 &&
    (s["observation_cursor"] === null || isId(s["observation_cursor"])) &&
    typeof s["input_stamp"] === "string" && /^[0-9a-f]{64}$/.test(s["input_stamp"]);
}

/** What a surface sends: M15's `status.feedback` body. The coordinator adds the rest at receipt. */
export interface StatusMark {
  agent_id: string;
  verdict: Verdict;
  correct: CorrectState | null;
  note: string | null;
  surface: Surface;
  /** The StatusView exactly as rendered. */
  shown: StatusView;
}

export type MarkParse = { ok: true; mark: StatusMark } | { ok: false; problem: string };

/** Validates a `status.feedback` body. A failure maps to E_INVALID_ARGUMENT. */
export function parseStatusMark(body: unknown): MarkParse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, problem: "the request must be an object" };
  const b = body as Record<string, unknown>;
  for (const field of Object.keys(b)) {
    if (!["agent_id", "verdict", "correct", "note", "surface", "shown"].includes(field)) return { ok: false, problem: `unknown field ${field.slice(0, 64)}` };
  }
  if (typeof b["agent_id"] !== "string" || !ID.test(b["agent_id"])) return { ok: false, problem: "agent_id must be an ID" };
  const verdict = b["verdict"];
  if (verdict !== "wrong" && verdict !== "right") return { ok: false, problem: "verdict must be wrong or right" };
  const correct = b["correct"] ?? null;
  if (verdict === "right" && correct !== null) return { ok: false, problem: "a right verdict carries correct: null" };
  if (verdict === "wrong" && !(correct === "not_sure" || isRuntimeState(correct))) return { ok: false, problem: "a wrong verdict names the correct runtime state or not_sure" };
  const note = b["note"] ?? null;
  if (note !== null && (typeof note !== "string" || characters(note) > STATUS_LIMITS.noteCharacters)) return { ok: false, problem: `note must be null or at most ${STATUS_LIMITS.noteCharacters} characters` };
  const surface = b["surface"];
  if (!(SURFACES as readonly unknown[]).includes(surface)) return { ok: false, problem: `surface must be one of ${SURFACES.join(", ")}` };
  const problems = statusViewProblems(b["shown"]);
  if (problems.length > 0) return { ok: false, problem: `shown is not a StatusView: ${problems.join("; ")}` };
  return {
    ok: true,
    mark: { agent_id: b["agent_id"], verdict, correct: correct as CorrectState | null, note: note === "" ? null : (note as string | null), surface: surface as Surface, shown: b["shown"] as StatusView },
  };
}

/** What the coordinator knows at receipt: the display arm and every arm's view at this instant. */
export interface MarkReceipt {
  id: string;
  ts: number;
  /** `status.display_arm`, default `control`. */
  shown_arm: string;
  /** Every arm's StatusView now; empty while the coordinator runs no resolver for the agent. */
  arms: Record<string, StatusView>;
  provider_version: string | null;
}

/** The writer-side request for `status.feedback.append`; the handler fills task, session, provider and cursor. */
export interface StatusFeedbackInput {
  id: string;
  ts: number;
  agent_id: string;
  surface: Surface;
  verdict: Verdict;
  correct: CorrectState | null;
  note: string | null;
  shown_arm: string;
  shown_view: StatusView;
  arms: Record<string, StatusView>;
  provider_version: string | null;
  /** Internal writer guard, never a public feedback field. */
  capture?: StatusCaptureStamp;
}

export function feedbackInput(mark: StatusMark, receipt: MarkReceipt): StatusFeedbackInput {
  return {
    id: receipt.id,
    ts: receipt.ts,
    agent_id: mark.agent_id,
    surface: mark.surface,
    verdict: mark.verdict,
    correct: mark.correct,
    note: mark.note,
    shown_arm: receipt.shown_arm,
    shown_view: mark.shown,
    arms: receipt.arms,
    provider_version: receipt.provider_version,
  };
}

/** Checks arm IDs, the arm bound, and that every view is a StatusView. */
export function armsProblems(arms: unknown): string[] {
  if (typeof arms !== "object" || arms === null || Array.isArray(arms)) return ["arms must be an object"];
  const entries = Object.entries(arms);
  const problems: string[] = [];
  if (entries.length > STATUS_LIMITS.arms) problems.push(`at most ${STATUS_LIMITS.arms} arms`);
  for (const [id, view] of entries) {
    if (!ARM_ID.test(id)) problems.push(`arm id ${JSON.stringify(id.slice(0, 32))} must match ${ARM_ID}`);
    const viewProblems = statusViewProblems(view);
    if (viewProblems.length > 0) problems.push(`arm ${id.slice(0, 32)}: ${viewProblems.join("; ")}`);
  }
  return problems;
}

// ---- status_samples ----

/** Section 3.1 R5: the five fields compared; `confirmed_at` and age are ignored. */
export type ArmTuple = Pick<StatusView, "state" | "source" | "activity" | "stale" | "corroboration">;
export const tupleOf = (v: ArmTuple): ArmTuple => ({ state: v.state, source: v.source, activity: v.activity, stale: v.stale, corroboration: v.corroboration });

export interface StatusSampleRow {
  id: string;
  ts: number;
  agent_id: string;
  session_id: string | null;
  runtime_epoch: number | null;
  arms_json: string;
  /** Internal immutable history binding, not an additional SQL column. */
  generation?: StatusCaptureRef;
}

/**
 * Emits one sample when any arm's tuple changes for an agent, carrying every arm's tuple.
 * A refresh-only update (same tuples, newer confirmed_at) emits nothing.
 * This optional cache retains at most the existing telemetry capacity of generation tuples.
 * Eviction can reoffer a tuple; writer-side last-row dedup remains authoritative.
 */
export class StatusSampler {
  readonly #last = new Map<string, string>();
  readonly #newId: () => string;

  constructor(newId: () => string) {
    this.#newId = newId;
  }

  observe(agent_id: string, session: { session_id: string; runtime_epoch: number; runtime_id?: string } | null, arms: Record<string, StatusView>, ts: number): StatusSampleRow | null {
    const tuples: Record<string, ArmTuple> = {};
    for (const id of Object.keys(arms).sort()) tuples[id] = tupleOf(arms[id]!);
    const json = JSON.stringify(tuples);
    const key = JSON.stringify([agent_id, session?.session_id ?? null, session?.runtime_epoch ?? null, session?.runtime_id ?? null]);
    if (this.#last.get(key) === json) return null;
    if (!this.#last.has(key) && this.#last.size >= TELEMETRY_LIMITS.capacity) {
      // FIFO by generation insertion, independent of source timestamps or delivery order.
      const oldest = this.#last.keys().next().value;
      if (oldest !== undefined) this.#last.delete(oldest);
    }
    this.#last.set(key, json);
    return { id: this.#newId(), ts, agent_id, session_id: session?.session_id ?? null, runtime_epoch: session?.runtime_epoch ?? null, arms_json: json };
  }

  /** Forget an agent (its runtime ended), so the next generation's first view is sampled. */
  forget(agent_id: string): void {
    const prefix = `${JSON.stringify([agent_id]).slice(0, -1)},`;
    for (const key of this.#last.keys()) if (key.startsWith(prefix)) this.#last.delete(key);
  }
}

const TUPLE_FIELDS = ["state", "source", "activity", "stale", "corroboration"];

/** Validates a status_samples row before it joins a batch. */
export function validateSampleRow(input: unknown): { ok: true; row: StatusSampleRow } | { ok: false; problems: string[] } {
  if (typeof input !== "object" || input === null) return { ok: false, problems: ["not an object"] };
  const r = input as Record<string, unknown>;
  const problems: string[] = [];
  if (Object.keys(r).some((field) => !["id", "ts", "agent_id", "session_id", "runtime_epoch", "arms_json", "generation"].includes(field))) problems.push("unknown sample field");
  if (typeof r["id"] !== "string" || !ID.test(r["id"])) problems.push("id must be an ID");
  if (typeof r["agent_id"] !== "string" || !ID.test(r["agent_id"])) problems.push("agent_id must be an ID");
  if (!Number.isSafeInteger(r["ts"])) problems.push("ts must be Unix milliseconds");
  if (r["generation"] !== undefined && !isStatusCaptureRef(r["generation"])) problems.push("invalid sample generation");
  if (r["session_id"] !== null && (typeof r["session_id"] !== "string" || !ID.test(r["session_id"]))) problems.push("session_id must be null or an ID");
  if (r["runtime_epoch"] !== null && !(Number.isSafeInteger(r["runtime_epoch"]) && (r["runtime_epoch"] as number) >= 1)) problems.push("runtime_epoch must be null or at least 1");
  let arms: unknown = null;
  try {
    arms = typeof r["arms_json"] === "string" ? JSON.parse(r["arms_json"]) : null;
  } catch {
    // reported below
  }
  if (typeof arms !== "object" || arms === null || Array.isArray(arms)) problems.push("arms_json must be a JSON object");
  else {
    const entries = Object.entries(arms);
    if (entries.length === 0 || entries.length > STATUS_LIMITS.arms) problems.push(`arms_json holds 1 to ${STATUS_LIMITS.arms} arms`);
    for (const [id, t] of entries) {
      if (!ARM_ID.test(id) || typeof t !== "object" || t === null || Object.keys(t).sort().join() !== [...TUPLE_FIELDS].sort().join()) {
        problems.push("an arm is not a five-field tuple");
        continue;
      }
      const tuple = t as Record<string, unknown>;
      if (!isRuntimeState(tuple["state"]) || !isStatusSource(tuple["source"]) ||
        typeof tuple["activity"] !== "string" || !["known", "unknown", "output_recent", "quiet"].includes(tuple["activity"]) || typeof tuple["stale"] !== "boolean" ||
        typeof tuple["corroboration"] !== "string" || !["not_required", "pending", "corroborated", "unverified"].includes(tuple["corroboration"])) problems.push("an arm has invalid tuple values");
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const sorted: Record<string, ArmTuple> = {};
  for (const id of Object.keys(arms as object).sort()) sorted[id] = tupleOf((arms as Record<string, ArmTuple>)[id]!);
  return { ok: true, row: { ...(r as unknown as StatusSampleRow), arms_json: JSON.stringify(sorted) } };
}

// ---- status_expiry_estimates (S2) ----

export interface ExpiryEstimate {
  provider: string;
  source: string;
  p95_s: number;
  sample_count: number;
  computed_at: number;
  window_from: number;
}

/** Nearest-rank p95 of non-negative values; null for an empty list. */
export function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

/**
 * The adaptive arm's `running` expiry for one provider and source: the measured p95 clamped to
 * 60-900 s, or the control value until at least 200 gaps exist (S2's cold-start rule).
 */
export function adaptiveExpirySeconds(estimate: Pick<ExpiryEstimate, "p95_s" | "sample_count"> | null, controlSeconds: number): number {
  if (estimate === null || estimate.sample_count < STATUS_LIMITS.coldStartGaps) return controlSeconds;
  return Math.min(STATUS_LIMITS.adaptiveMaxS, Math.max(STATUS_LIMITS.adaptiveMinS, estimate.p95_s));
}
