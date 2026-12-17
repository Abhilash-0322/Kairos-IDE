// M8-C11: every StatusView carries its source and age. This is the schema check surfaces and
// fixtures run; it rejects a view missing any field of section 8.5, and any field it does not know.
import { RUNTIME_STATES } from "../states.js";
import { STATUS_SOURCES, WAIT_REASONS } from "./policy.js";

const ACTIVITY = ["known", "unknown", "output_recent", "quiet"];
const CORROBORATION = ["not_required", "pending", "corroborated", "unverified"];
const ENDED = [null, "exited", "killed", "terminated", "host_drain", "runtime_lost", "epoch_mismatch", "workspace_trashed"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const oneOf = (values: readonly unknown[]) => (v: unknown) => values.includes(v);
const isoTime = (v: unknown) => typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v));

const FIELDS: Record<string, (v: unknown) => boolean> = {
  state: oneOf(RUNTIME_STATES),
  activity: oneOf(ACTIVITY),
  source: oneOf(STATUS_SOURCES),
  channel: (v) => typeof v === "string" && v.length > 0,
  since: isoTime,
  confirmed_at: isoTime,
  stale: (v) => typeof v === "boolean",
  provider_state: (v) => v === null || typeof v === "string",
  corroboration: oneOf(CORROBORATION),
  ended: oneOf(ENDED),
  exit_code: (v) => v === null || Number.isInteger(v),
  completion: (v) =>
    v === null ||
    (typeof v === "object" && Object.keys(v as object).length === 2 && typeof (v as { completion_id?: unknown }).completion_id === "string" && typeof (v as { verified?: unknown }).verified === "boolean"),
  // KAI-105: Idle or Question for waiting_input, null otherwise.
  wait_reason: oneOf([null, ...WAIT_REASONS]),
};

/** The problems with `value` as a StatusView; empty when it is one. */
export function statusViewProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["not an object"];
  const problems: string[] = [];
  for (const [field, ok] of Object.entries(FIELDS)) {
    if (!Object.hasOwn(value, field)) problems.push(`missing ${field}`);
    else if (!ok((value as Record<string, unknown>)[field])) problems.push(`bad ${field}: ${JSON.stringify((value as Record<string, unknown>)[field])}`);
  }
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(FIELDS, field)) problems.push(`unknown field ${field}`);
  }
  return problems;
}

export function assertStatusView(value: unknown): void {
  const problems = statusViewProblems(value);
  if (problems.length > 0) throw new Error(`not a StatusView: ${problems.join("; ")}`);
}

/** Age is `now - confirmed_at` (section 8.5), in milliseconds. */
export const statusAge = (view: { confirmed_at: string }, now: number): number => now - Date.parse(view.confirmed_at);
