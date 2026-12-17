// M8 section 8.1 and M20 section 5: storing one status observation, and the transition it drives,
// in one transaction. kairosd's hook sink (outline 1.9) runs the status engine (status/resolve.ts)
// on its tracker first; this handler writes what the engine decided:
//   - the observation row, always, even when it changes nothing (section 6.2 row 18);
//   - the section 6.2 transition, only when the engine said `transition` and the session has not
//     changed since the sink read it (its `revision`), with the attention it raises (M20-C1).
// Telemetry: it runs through storage `apply`, so it writes no receipt (M4 section 7.1).
import { refuse } from "../errors.js";
import { getSession, transitionSession } from "../identity.js";
import { isRuntimeState, snapshotOf, type RuntimeState, type RuntimeTrigger } from "../states.js";
import { isStatusSource } from "../status/policy.js";
import type { Observation } from "../status/resolve.js";
import { observationRow } from "../status/row.js";
import { waitSummary } from "./record.js";
import type { DomainTx } from "../tx.js";

type Args = Record<string, unknown>;

const isObject = (value: unknown): value is Args => typeof value === "object" && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The stored observation, checked field by field: kairosd built it, but nothing unchecked reaches the table. */
function observationArg(raw: unknown): Observation {
  if (!isObject(raw)) return refuse("E_INVALID_ARGUMENT", "observation must be an object", { field: "observation" });
  const bad = (field: string): never => refuse("E_INVALID_ARGUMENT", `observation.${field} is not valid`, { field: `observation.${field}` });
  if (typeof raw["session_id"] !== "string") bad("session_id");
  const epoch = raw["runtime_epoch"];
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) bad("runtime_epoch");
  if (!isStatusSource(raw["source"])) bad("source");
  if (typeof raw["channel"] !== "string" || raw["channel"].length === 0 || raw["channel"].length > 128) bad("channel");
  if (!isTime(raw["observed_at"])) bad("observed_at");
  if (!isTime(raw["received_at"])) bad("received_at");
  if (raw["expires_at"] !== null && !isTime(raw["expires_at"])) bad("expires_at");
  if (raw["state"] !== null && !isRuntimeState(raw["state"])) bad("state");
  if (raw["provider_state"] !== null && (typeof raw["provider_state"] !== "string" || raw["provider_state"].length > 256)) bad("provider_state");
  if (raw["ends"] !== null && raw["ends"] !== "turn" && raw["ends"] !== "session") bad("ends");
  if (raw["activity"] !== null && raw["activity"] !== "output_recent" && raw["activity"] !== "quiet") bad("activity");
  if (raw["detail"] !== undefined && !isObject(raw["detail"])) bad("detail");
  return raw as unknown as Observation;
}

/**
 * The trigger an observation proposes (M8 section 8.3; the same mapping the status engine applies).
 * `completed` is never proposed by an observation: it needs a verified completion (section 9).
 */
function triggerFor(state: RuntimeState | null, source: Observation["source"]): RuntimeTrigger | null {
  switch (state) {
    case "waiting_input":
    case "waiting_approval":
    case "blocked":
      return { kind: "status", to: state, source };
    case "running":
      return { kind: "activity", source };
    case "failed":
      return { kind: "failure_reported", source };
    default:
      return null;
  }
}

export type RecordObservationResult =
  | { stale: false; observation_id: string; applied: boolean; state: string; attention_id: string | null }
  | { stale: true; observation_id: null; applied: false; state: string; attention_id: null };

/**
 * `session.record_observation`: args `{ observation, transition }`, where `transition` is null or
 * `{ expected_revision, wait_reason? }`: the session revision the status engine decided against, and
 * for a waiting_input entry the engine's wait reason (KAI-105), which sets the record's summary.
 */
export function recordSessionObservation(tx: DomainTx, raw: unknown): RecordObservationResult {
  if (!isObject(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  const obs = observationArg(raw["observation"]);
  const session = getSession(tx, obs.session_id) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: obs.session_id });
  if (session.epoch !== obs.runtime_epoch) {
    // Section 8.4: a report for another generation is refused before it is recorded.
    return { stale: true, observation_id: null, applied: false, state: session.state, attention_id: null };
  }
  const row = observationRow(tx.newId(), session.agent_id, obs);
  const resolution = raw["resolution"];
  if (resolution !== undefined) {
    if (!isObject(resolution) || typeof resolution["expected_revision"] !== "number" || (resolution["driven_at"] !== null && !isTime(resolution["driven_at"]))) {
      return refuse("E_INVALID_ARGUMENT", "resolution must be { expected_revision, driven_at }", { field: "resolution" });
    }
    if (resolution["expected_revision"] === session.revision && isTime(resolution["driven_at"])) {
      // Internal resolver metadata, not a provider observation field. The existing ordering
      // watermark includes refreshes that append no state event. A stale read cannot replace it.
      row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), coordinator_driven_at: resolution["driven_at"] });
    }
  }
  tx.run(
    "INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    row.id,
    row.agent_id,
    row.source,
    row.observed_at,
    row.expires_at,
    row.payload_json,
  );
  const transition = raw["transition"];
  if (transition === null || transition === undefined) {
    return { stale: false, observation_id: row.id, applied: false, state: session.state, attention_id: null };
  }
  if (!isObject(transition) || typeof transition["expected_revision"] !== "number") {
    return refuse("E_INVALID_ARGUMENT", "transition must be null or { expected_revision }", { field: "transition" });
  }
  const trigger = triggerFor(obs.state, obs.source);
  if (trigger === null) return refuse("E_INVALID_ARGUMENT", `an observation of ${String(obs.state)} proposes no transition`, { field: "transition" });
  if (session.revision !== transition["expected_revision"] || !snapshotOf(session).live) {
    // The session moved after the sink read it; the observation stays recorded, the state is the newer one.
    return { stale: false, observation_id: row.id, applied: false, state: session.state, attention_id: null };
  }
  // KAI-105: the engine's wait reason for a waiting_input entry names the record idle or question.
  // A question also records reason `question`, the value attention.set's question raise records.
  const summary = obs.state === "waiting_input" ? waitSummary(transition["wait_reason"]) : null;
  const reason = summary !== null && transition["wait_reason"] === "question" ? "question" : null;
  const { result, attention } = transitionSession(tx, session, trigger, { channel: obs.channel, observed_at: obs.observed_at, ...(summary === null ? {} : { summary }), ...(reason === null ? {} : { reason }) });
  return { stale: false, observation_id: row.id, applied: result.applied, state: result.state, attention_id: attention.raised?.attention_id ?? null };
}
