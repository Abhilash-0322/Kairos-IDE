// Durable inputs for M8's existing status resolver. Reads never infer state from terminal text
// or replay transitions: the committed sessions row remains authoritative.
import { createHash } from "node:crypto";
import type { SessionRow } from "../identity.js";
import { snapshotOf } from "../states.js";
import { isStatusSource } from "../status/policy.js";
import { startTracker, type StatusTracker } from "../status/resolve.js";
import { observationFromRow, type ObservationRow } from "../status/row.js";
import type { DomainQueryDb, DomainTx } from "../tx.js";
import { attentionQueries } from "./queries.js";
import type { AttentionRecord } from "./record.js";

export interface AgentStatusInputs {
  session: SessionRow | null;
  tracker: StatusTracker | null;
  attention: AttentionRecord[];
  latest_completion: Record<string, unknown> | null;
}

/** Internal immutable identity. Provider conversation IDs and process IDs are never keys. */
export interface StatusCaptureRef {
  readonly agent_id: string;
  readonly task_id: string;
  readonly provider: string;
  readonly session_id: string;
  readonly runtime_epoch: number;
  readonly runtime_id: string;
}

export interface StatusCaptureStamp {
  readonly ref: StatusCaptureRef;
  readonly session_revision: number;
  readonly observation_cursor: string | null;
  readonly input_stamp: string;
}

/** Exact recorded launch provenance for the existing provider policy lookup. No diagnostics. */
export interface CapturedStatusPolicyInputs {
  readonly provider: string | null;
  readonly version: string | null;
  readonly hooks: "enabled" | "gated" | "off" | "none" | null;
  readonly health: "pending" | "trusted" | "unavailable" | null;
}

export interface CapturedStatusInputs extends StatusCaptureStamp {
  readonly inputs: AgentStatusInputs;
  readonly policy_inputs: Readonly<CapturedStatusPolicyInputs>;
}

export type StatusCaptureTarget = { agent_id: string } | { session_id: string; runtime_epoch: number; runtime_id?: string };

export function sameStatusRef(a: StatusCaptureRef, b: StatusCaptureRef): boolean {
  return a.agent_id === b.agent_id && a.task_id === b.task_id && a.provider === b.provider &&
    a.session_id === b.session_id && a.runtime_epoch === b.runtime_epoch && a.runtime_id === b.runtime_id;
}

/**
 * Invoke in a writer transaction (attention.capture_status), or inside the status write
 * itself. Multiple reader statements alone do not establish a coherent SQLite snapshot.
 */
export function captureStatusInputs(db: DomainQueryDb, target: StatusCaptureTarget): CapturedStatusInputs | null {
  const requested = "agent_id" in target ? null : db.get("SELECT agent_id FROM sessions WHERE id = ?", target.session_id) as { agent_id: string } | undefined;
  const agentId = "agent_id" in target ? target.agent_id : requested?.agent_id;
  if (typeof agentId !== "string") return null;
  const agent = db.get("SELECT id, task_id, provider FROM agents WHERE id = ?", agentId) as { id: string; task_id: string; provider: string } | undefined;
  if (agent === undefined) return null;
  const inputs = agentStatusInputs(db, agentId);
  const session = inputs.session;
  if (session === null || inputs.tracker === null || session.agent_id !== agent.id || session.task_id !== agent.task_id) return null;
  if ("session_id" in target && (session.id !== target.session_id || session.epoch !== target.runtime_epoch ||
    (target.runtime_id !== undefined && session.runtime_id !== target.runtime_id))) return null;
  const ref: StatusCaptureRef = { agent_id: agent.id, task_id: agent.task_id, provider: agent.provider,
    session_id: session.id, runtime_epoch: session.epoch, runtime_id: session.runtime_id };
  // Insertion order, scoped to this generation. A delayed observation still changes the
  // capture token; its source timestamp is not a delivery or commit-order watermark.
  const cursor = db.get(
    "SELECT id FROM observations WHERE agent_id = ? AND json_extract(payload_json, '$.session_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = ? ORDER BY rowid DESC LIMIT 1",
    agentId, session.id, session.epoch,
  ) as { id: string } | undefined;
  const tracker = inputs.tracker;
  // Version/hook-health updates live in the existing operation descriptor, not the
  // session revision. Select only policy metadata; argv/environment/text never enter a stamp.
  const launchPolicy = (db.get(
    `SELECT
       CASE WHEN json_type(recovery_payload, '$.launch.runtime.provider') = 'text'
         THEN json_extract(recovery_payload, '$.launch.runtime.provider') END AS provider,
       CASE WHEN json_type(recovery_payload, '$.launch.runtime.version') = 'text'
         THEN json_extract(recovery_payload, '$.launch.runtime.version') END AS version,
       CASE WHEN json_extract(recovery_payload, '$.launch.runtime.hooks') IN ('enabled','gated','off','none')
         THEN json_extract(recovery_payload, '$.launch.runtime.hooks') END AS hooks,
       CASE WHEN json_extract(recovery_payload, '$.launch.hook_health.health') IN ('pending','trusted','unavailable')
         THEN json_extract(recovery_payload, '$.launch.hook_health.health') END AS health
     FROM operations WHERE resource_id = ? AND kind IN ('session.spawn','session.resume')
       AND json_extract(recovery_payload, '$.runtime_id') = ?
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    session.id, session.runtime_id,
  ) as CapturedStatusPolicyInputs | undefined) ?? { provider: null, version: null, hooks: null, health: null };
  // Hash only resolver metadata, never prompt/output, artifact paths, or completion text.
  const observations = tracker.observations.map(({ detail: _detail, ...observation }) => observation);
  const input_stamp = createHash("sha256").update(JSON.stringify({ ref, revision: session.revision,
    observation_cursor: cursor?.id ?? null, snapshot: tracker.snapshot, since: tracker.since,
    origin: tracker.origin, driven_at: tracker.driven_at, ended: tracker.ended,
    exit_code: tracker.exit_code, completion: tracker.completion, observations, launchPolicy })).digest("hex");
  return { ref, session_revision: session.revision, observation_cursor: cursor?.id ?? null, input_stamp, inputs,
    policy_inputs: Object.freeze({ ...launchPolicy }) };
}

/** Strict freshness is for explicit feedback only, never for historical sample ingestion. */
export function statusCaptureMatches(db: DomainQueryDb, expected: StatusCaptureStamp): boolean {
  const current = captureStatusInputs(db, { agent_id: expected.ref.agent_id });
  return current !== null && sameStatusRef(current.ref, expected.ref) &&
    current.session_revision === expected.session_revision && current.observation_cursor === expected.observation_cursor &&
    current.input_stamp === expected.input_stamp;
}

/** Historical telemetry binds to the original generation, without any freshness check. */
export function validateHistoricalGeneration(db: DomainQueryDb, ref: StatusCaptureRef): boolean {
  const agent = db.get("SELECT task_id, provider FROM agents WHERE id = ?", ref.agent_id) as { task_id: string; provider: string } | undefined;
  if (agent?.task_id !== ref.task_id || agent.provider !== ref.provider) return false;
  const session = db.get("SELECT agent_id, task_id, epoch, runtime_id FROM sessions WHERE id = ?", ref.session_id) as { agent_id: string; task_id: string; epoch: number; runtime_id: string } | undefined;
  if (session?.agent_id !== ref.agent_id || session.task_id !== ref.task_id) return false;
  if (session.epoch === ref.runtime_epoch && session.runtime_id === ref.runtime_id) return true;
  return db.get(
    "SELECT 1 FROM events WHERE aggregate_id = ? AND type = 'runtime.started' AND json_extract(payload_json, '$.agent_id') = ? AND json_extract(payload_json, '$.task_id') = ? AND json_extract(payload_json, '$.runtime_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = ? LIMIT 1",
    ref.session_id, ref.agent_id, ref.task_id, ref.runtime_id, ref.runtime_epoch,
  ) !== undefined;
}

/** Optional internal result decoration. Callers strip it before returning public bodies. */
export function withStatusCapture<T>(tx: DomainTx, raw: unknown, write: () => T): T | (T & { status_capture: CapturedStatusInputs | null; status_capture_failed?: boolean }) {
  const result = write();
  if (typeof raw !== "object" || raw === null || (raw as Record<string, unknown>)["capture_status"] !== true) return result;
  try {
    const args = raw as Record<string, unknown>;
    const source = typeof args["observation"] === "object" && args["observation"] !== null ? args["observation"] as Record<string, unknown> : args;
    const session_id = source["session_id"];
    const epoch = source["runtime_epoch"];
    const session = typeof session_id === "string" ? tx.get("SELECT epoch FROM sessions WHERE id = ?", session_id) as { epoch: number } | undefined : undefined;
    const runtime_epoch = typeof epoch === "number" ? epoch : session?.epoch;
    const capture = typeof session_id === "string" && typeof runtime_epoch === "number" ? captureStatusInputs(tx, { session_id, runtime_epoch }) : null;
    return { ...result, status_capture: capture };
  } catch {
    // Optional telemetry must not roll back the successful authoritative state write.
    return { ...result, status_capture: null, status_capture_failed: true };
  }
}

export function agentStatusInputs(db: DomainQueryDb, agentId: string): AgentStatusInputs {
  const session = (db.get("SELECT * FROM sessions WHERE agent_id = ? ORDER BY id DESC LIMIT 1", agentId) as SessionRow | undefined) ?? null;
  // The integration owner numbers pending migrations. Older installations may still have
  // only the identity schema, and must keep serving compatibility-core identity reads.
  const hasAttention = db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'attention'") !== undefined;
  const hasCompletions = db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'completions'") !== undefined;
  const latest = hasCompletions && session !== null ? db.get("SELECT id FROM completions WHERE agent_id = ? AND runtime_id = ? ORDER BY id DESC LIMIT 1", agentId, session.runtime_id) as { id: string } | undefined : undefined;
  const latest_completion = latest === undefined ? null : attentionQueries["completion.get"](db, { completion_id: latest.id });
  const attention = hasAttention ? attentionQueries["attention.open"](db, { agent_id: agentId }).filter((record) => session === null || record.runtime_id === null || record.runtime_id === session.runtime_id) : [];
  if (session === null) return { session, tracker: null, attention, latest_completion };

  const event = db.get(
    "SELECT occurred_at, payload_json FROM events WHERE aggregate_id = ? AND type = 'session.state_changed' AND json_extract(payload_json, '$.runtime_epoch') = ? ORDER BY seq DESC LIMIT 1",
    session.id, session.epoch,
  ) as { occurred_at: number; payload_json: string } | undefined;
  const stateChange = db.get(
    "SELECT occurred_at, payload_json FROM events WHERE aggregate_id = ? AND type = 'session.state_changed' AND json_extract(payload_json, '$.runtime_epoch') = ? AND json_extract(payload_json, '$.from') <> json_extract(payload_json, '$.to') ORDER BY seq DESC LIMIT 1",
    session.id, session.epoch,
  ) as { occurred_at: number; payload_json: string } | undefined;
  const payload = event === undefined ? {} : JSON.parse(event.payload_json) as Record<string, unknown>;
  // Keep the newest observations per source, so a noisy lower source cannot evict a held
  // higher source. The same bounded history feeds the sink after a coordinator restart.
  const rows = db.all(
    `SELECT * FROM (
       SELECT *, row_number() OVER (PARTITION BY source ORDER BY observed_at DESC, id DESC) AS source_row
       FROM observations WHERE agent_id = ? AND json_extract(payload_json, '$.session_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = ?
     ) WHERE source_row <= 64 ORDER BY observed_at, id`,
    agentId, session.id, session.epoch,
  ) as ObservationRow[];
  const observations = rows.map(observationFromRow);
  const statePayload = stateChange === undefined ? {} : JSON.parse(stateChange.payload_json) as Record<string, unknown>;
  // Process startup never advances the resolver's ordering watermark. Observation refreshes
  // do, even without a state-change event; retain the engine's committed watermark too.
  const stateDriver = isStatusSource(statePayload["source"]) && statePayload["source"] !== "process"
    ? typeof statePayload["observed_at"] === "number" ? statePayload["observed_at"] : stateChange!.occurred_at
    : Number.NEGATIVE_INFINITY;
  const drivenAt = rows.reduce((latest, row) => {
    const value = (JSON.parse(row.payload_json) as Record<string, unknown>)["coordinator_driven_at"];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(latest, value) : latest;
  }, stateDriver);
  const at = typeof payload["observed_at"] === "number" ? payload["observed_at"] : event?.occurred_at ?? session.updated_at;
  const source = isStatusSource(payload["source"]) ? payload["source"] : "process";
  const channel = typeof payload["channel"] === "string" ? payload["channel"] : "kairosd:storage";
  const exit = session.exit_json === null ? null : JSON.parse(session.exit_json) as { code?: number; exit_code?: number; reason?: string };
  const ended = session.ended ?? exit?.reason ?? null;
  const tracker: StatusTracker = {
    ...startTracker(session.id, session.epoch, session.created_at),
    snapshot: snapshotOf(session),
    since: stateChange?.occurred_at ?? session.created_at,
    origin: { source, channel, at, provider_state: null },
    observations,
    driven_at: drivenAt,
    ended: ended === "launch_failed" ? null : ended as StatusTracker["ended"],
    exit_code: exit?.code ?? exit?.exit_code ?? null,
    completion: latest_completion?.["runtime_id"] === session.runtime_id
      ? { completion_id: latest_completion["completion_id"] as string, verified: latest_completion["verified"] === true }
      : null,
  };
  // A committed host-running state is a process fact, not activity evidence. Supply that
  // fact through the existing resolver, which renders running with unknown activity.
  if (tracker.snapshot.live) {
    const process = db.get("SELECT occurred_at FROM events WHERE aggregate_id = ? AND type = 'runtime.started' AND json_extract(payload_json, '$.runtime_epoch') = ? ORDER BY seq DESC LIMIT 1", session.id, session.epoch) as { occurred_at: number } | undefined;
    const processAt = process?.occurred_at ?? session.created_at;
    tracker.observations = [...observations, {
      observation_id: null, session_id: session.id, runtime_epoch: session.epoch,
      source: "process", channel: "kairosd:process", observed_at: processAt, received_at: processAt, expires_at: null,
      state: "running", provider_state: null, ends: null, activity: null,
    }];
  }
  return { session, tracker, attention, latest_completion };
}
