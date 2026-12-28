// Analytics wire boundary. Runtime analytics imports remain optional at startup.
// Project supported wire fields before the unchanged strict private normalizers.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./handlers.js";
import type { UsageService } from "../usage.js";

// Keep aligned with protocol owner's wire-projection.proposed.json. Dictionary entries in
// component_detail are data, not schema properties: forward every entry for validation.
const RECORD_FIELDS = ["id", "revision", "ts", "source", "component", "provider", "model", "task_id", "run_id", "scope",
  "characters", "estimate_method", "actual_input_tokens", "actual_output_tokens", "actual_total_tokens", "cached_input_tokens", "component_detail"] as const;
const QUERY_FIELDS = ["group_by", "from", "to", "filter"] as const;
const SESSIONS_FIELDS = ["from", "to", "time_zone", "cursor", "limit"] as const;
const FILTER_FIELDS = ["task_id", "project_id", "provider", "model", "source", "component"] as const;
const FEEDBACK_FIELDS = ["agent_id", "verdict", "correct", "note", "surface", "shown"] as const;
const VIEW_FIELDS = ["state", "activity", "source", "channel", "since", "confirmed_at", "stale", "provider_state", "corroboration", "ended", "exit_code", "completion", "wait_reason"] as const;
const COMPLETION_FIELDS = ["completion_id", "verified"] as const;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const pick = (value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));

function queryBody(body: Record<string, unknown>): Record<string, unknown> {
  const projected = pick(body, QUERY_FIELDS);
  if (object(projected["filter"])) projected["filter"] = pick(projected["filter"], FILTER_FIELDS);
  return projected;
}

function feedbackBody(body: Record<string, unknown>): Record<string, unknown> {
  const projected = pick(body, FEEDBACK_FIELDS);
  if (object(projected["shown"])) {
    const shown = pick(projected["shown"], VIEW_FIELDS);
    if (object(shown["completion"])) shown["completion"] = pick(shown["completion"], COMPLETION_FIELDS);
    projected["shown"] = shown;
  }
  return projected;
}

export interface UsageWireCounters {
  recorded: number;
  unavailable: number;
}

/** No startup backlog: every preinit/unavailable record is immediately dropped and counted. */
export function registerUsage(
  handlers: HandlerRegistry,
  current: () => UsageService | null,
  ready: () => Promise<UsageService | null>,
  options: { dropped?: (rows: number, reason: "unavailable") => void } = {},
): { readonly counters: UsageWireCounters } {
  const counters: UsageWireCounters = { recorded: 0, unavailable: 0 };
  let settled = false;
  // ONE subscription per registration, independent of the number of incoming records.
  // Rejection means completed-unavailable and must not leak an unhandled rejection.
  try { void ready().then(() => { settled = true; }, () => { settled = true; }); }
  catch { settled = true; }
  const available = (): UsageService => {
    const service = current();
    // A reader that already exists stays usable during recovery.
    if (service !== null) return service;
    return failWith(kspError(settled ? "E_INTERNAL" : "E_NOT_READY", settled ? "analytics is unavailable" : "analytics is initializing"));
  };
  handlers.register("usage.record", (request, body) => {
    counters.recorded += 1;
    const service = current();
    if (service !== null) service.record(pick(body, RECORD_FIELDS), request.binding);
    else {
      counters.unavailable += 1;
      try { options.dropped?.(1, "unavailable"); } catch { /* Diagnostics never fail telemetry. */ }
    }
    return {};
  });
  handlers.register("usage.query", async (_request, body) => available().query(queryBody(body)));
  // KAI-127: read-only, desktop and cli; unknown fields are ignored like usage.query's.
  handlers.register("usage.sessions", async (_request, body) => available().sessions(pick(body, SESSIONS_FIELDS)));
  handlers.register("status.feedback", async (_request, body) => {
    await available().feedback(feedbackBody(body));
    // Ratified public ACK is empty. Keep the service's ID/cursor result internal.
    return {};
  });
  return { get counters() { return { ...counters }; } };
}
