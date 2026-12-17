// KAI-159 lane 2: the storage half of restart.ts. No I/O; each handler runs in one transaction.
//
// Handlers (writer):
//   restart.reclassify      apply: an OS-stop signal death (row 11 `failed`) becomes `sleeping`
//   restart.repair_refused_resumes  apply (KAI-233): a resume that never started, recorded `failed`
//                           before row 5 told it from a first launch, becomes `sleeping`
//   restart.suspend_record  apply: session.suspend_for_restart closed this generation (event session.suspended)
// Queries (reader):
//   restart.candidates      ended generations whose row changed since a time, or (KAI-220) that a pause
//                           at or after `paused_since` left sleeping, with what eligibility reads
//   restart.last_event_before  the newest journal write before a time (the last kairosd's last act)
//   restart.live            the live durable generations, for the suspend
//   restart.session         one session's current generation and its suspend (KAI-220 session.pause, Play)
//   restart.live_count      occupied PTY host slots (live plus starting), for the auto-resume cap
import { dedupeKey, isLive, resolveKey } from "@kairos/domain";
import type { LaunchSpec, ManifestEntry } from "@kairos/providers";
import type { LaunchTx, QueryDb } from "./module.js";
import type { RestartCandidate, SuspendReason, TurnState } from "./restart.js";

/** KAI-233: what a session says after a resume that could not start. The conversation is untouched, so nothing failed. */
export const RESUME_REFUSED = "Kairos could not reopen this conversation, so the agent is asleep. The conversation is unchanged. Press Play to try again.";

const REASONS = new Set(["restart", "logout", "shutdown", "pause", "user_pause"]);
const TURNS = new Set(["idle", "mid_turn", "question", "unknown"]);
const CAUSES = new Set(["host_lost", "host_drain", "signal", "suspended"]);

interface Row {
  id: string; task_id: string; agent_id: string; runtime_id: string; epoch: number; state: string;
  terminating: number; ended: string | null; exit_json: string | null; updated_at: number;
}

function reclassify(tx: LaunchTx, raw: unknown): unknown {
  const a = raw as { session_id: string; runtime_epoch: number; cause: string; evidence: Record<string, unknown> };
  if (!CAUSES.has(a.cause)) throw new Error("restart.reclassify needs a known cause");
  const row = tx.get("SELECT * FROM sessions WHERE id = ?", a.session_id) as Row | undefined;
  if (row === undefined || row.epoch !== a.runtime_epoch) return { changed: false };
  const exit = row.exit_json === null ? null : (JSON.parse(row.exit_json) as Record<string, unknown>);
  if (row.state !== "failed" || row.ended !== null || exit?.["reason"] !== "killed") return { changed: false };
  tx.run("UPDATE sessions SET state = 'sleeping', revision = revision + 1, updated_at = ? WHERE id = ?", tx.now(), row.id);
  const base = { session_id: row.id, agent_id: row.agent_id, task_id: row.task_id, runtime_id: row.runtime_id, runtime_epoch: row.epoch };
  // Row 12's outcome (a process that ended sleeps), reached late: the signal came from the OS stop,
  // not from the agent failing. The original exit stays recorded in exit_json.
  tx.appendEvent("session.state_changed", { type: "session", id: row.id },
    { ...base, from: "failed", to: "sleeping", terminating: false, row: 12, reclassified_from_row: 11, cause: a.cause,
      source: "process", channel: "kairosd:restart", observed_at: tx.now() });
  tx.appendEvent("session.reclassified", { type: "session", id: row.id }, { ...base, from: "failed", to: "sleeping", cause: a.cause, evidence: a.evidence });
  return { changed: true };
}

/**
 * KAI-233: before row 5 told a resume from a first launch, a refused resume (an updated CLI, a full
 * host) was stored `failed` with `launch_failed`, though its conversation was intact. Those rows
 * sleep, and their fault records clear. A first launch (epoch 1) and a generic relaunch, which
 * continues no conversation, stay `failed`. Idempotent: later startups find nothing.
 */
function repairRefusedResumes(tx: LaunchTx): unknown {
  const rows = tx.all(
    `SELECT s.* FROM sessions s JOIN agents a ON a.id = s.agent_id
     WHERE s.state = 'failed' AND s.ended = 'launch_failed' AND s.epoch > 1 AND a.provider <> 'generic' AND a.provider_session_id IS NOT NULL
     ORDER BY s.id`) as Row[];
  for (const row of rows) {
    tx.run("UPDATE sessions SET state = 'sleeping', ended = NULL, remediation = ?, revision = revision + 1, updated_at = ? WHERE id = ?", RESUME_REFUSED, tx.now(), row.id);
    const base = { session_id: row.id, agent_id: row.agent_id, task_id: row.task_id, runtime_id: row.runtime_id, runtime_epoch: row.epoch };
    tx.appendEvent("session.state_changed", { type: "session", id: row.id },
      { ...base, from: "failed", to: "sleeping", terminating: false, row: 5, cause: "resume_refused", source: "process", channel: "kairosd:restart", observed_at: tx.now() });
    tx.appendEvent("session.reclassified", { type: "session", id: row.id }, { ...base, from: "failed", to: "sleeping", cause: "resume_refused", evidence: { ended: row.ended } });
    resolveKey(tx, dedupeKey({ scope: "agent", agent_id: row.agent_id, task_id: row.task_id, session_id: row.id, host_session_id: null, kind: "runtime_fault", reason: "launch_failed" }), "cleared");
  }
  return { repaired: rows.map((row) => row.id) };
}

function suspendRecord(tx: LaunchTx, raw: unknown): unknown {
  const a = raw as { session_id: string; runtime_epoch: number; reason: SuspendReason; turn: TurnState; command_id: string };
  if (!REASONS.has(a.reason) || !TURNS.has(a.turn)) throw new Error("restart.suspend_record needs a reason and a turn state");
  const row = tx.get("SELECT * FROM sessions WHERE id = ?", a.session_id) as Row | undefined;
  if (row === undefined || row.epoch !== a.runtime_epoch || !isLive(row)) return { recorded: false };
  tx.appendEvent("session.suspended", { type: "session", id: row.id },
    { session_id: row.id, agent_id: row.agent_id, task_id: row.task_id, runtime_id: row.runtime_id, runtime_epoch: row.epoch,
      reason: a.reason, turn: a.turn, suspend_command_id: a.command_id, at: tx.now() });
  return { recorded: true };
}

export const handlers: Record<string, (tx: LaunchTx, args: unknown) => unknown> = {
  "restart.reclassify": reclassify,
  "restart.repair_refused_resumes": repairRefusedResumes,
  "restart.suspend_record": suspendRecord,
};

type CandidateRow = Omit<RestartCandidate, "provider_home" | "version" | "entry" | "suspend"> & { spawn_payload: string | null; suspend_json: string | null };

function candidates(db: QueryDb, raw: unknown): RestartCandidate[] {
  const since = Number((raw as { since?: unknown }).since ?? 0);
  // A pause can be hours old, older than any restart window: its sleeping generation is a candidate
  // whatever its updated_at. Absent, no pause qualifies on age alone.
  const pausedSince = (raw as { paused_since?: unknown }).paused_since;
  const pauses = typeof pausedSince === "number" && Number.isFinite(pausedSince) ? pausedSince : null;
  const rows = db.all(
    `SELECT s.id AS session_id, s.epoch AS runtime_epoch, s.runtime_id, s.agent_id, s.task_id, s.state, s.ended, s.exit_json,
       s.terminating, s.updated_at, a.provider, a.provider_session_id, a.resolution AS agent_resolution, t.status AS task_status,
       w.state AS workspace_state, w.immutable_path AS cwd,
       (SELECT o.recovery_payload FROM operations o WHERE o.kind IN ('session.spawn','session.resume') AND o.resource_id = s.id
          AND json_extract(o.recovery_payload, '$.runtime_id') = s.runtime_id ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS spawn_payload,
       (SELECT e.payload_json FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.suspended'
          AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch ORDER BY e.seq DESC LIMIT 1) AS suspend_json
     FROM sessions s JOIN agents a ON a.id = s.agent_id JOIN workspaces w ON w.id = s.workspace_id LEFT JOIN tasks t ON t.id = s.task_id
     WHERE s.state IN ('sleeping', 'failed', 'cancelled') AND (s.updated_at >= ? OR (? IS NOT NULL AND s.state = 'sleeping' AND EXISTS (
       SELECT 1 FROM events p WHERE p.aggregate_id = s.id AND p.type = 'session.suspended' AND p.occurred_at >= ?
         AND json_extract(p.payload_json, '$.reason') = 'pause' AND json_extract(p.payload_json, '$.runtime_epoch') = s.epoch)))
     ORDER BY s.updated_at, s.id`, since, pauses, pauses) as CandidateRow[];
  return rows.map(({ spawn_payload, suspend_json, ...row }) => {
    const launch = spawn_payload === null ? undefined : (JSON.parse(spawn_payload) as { launch?: { manifest_entry?: ManifestEntry; provider_home?: string | null; runtime?: LaunchSpec["runtime"] } }).launch;
    const suspend = suspend_json === null ? null : (JSON.parse(suspend_json) as { at: number; reason: SuspendReason; turn: TurnState });
    return {
      ...row,
      provider_home: typeof launch?.provider_home === "string" ? launch.provider_home : null,
      version: typeof launch?.runtime?.version === "string" ? launch.runtime.version : null,
      entry: launch?.manifest_entry ?? null,
      suspend: suspend === null ? null : { at: suspend.at, reason: suspend.reason, turn: suspend.turn },
    };
  });
}

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  "restart.candidates": candidates,
  "restart.last_event_before": (db, raw) => {
    const before = Number((raw as { before?: unknown }).before ?? 0);
    const row = db.get("SELECT MAX(occurred_at) AS at FROM events WHERE occurred_at < ?", before) as { at: number | null } | undefined;
    return row?.at ?? null;
  },
  "restart.live": (db) => (db.all(
    `SELECT s.id AS session_id, s.epoch AS runtime_epoch, s.state, s.ended, s.exit_json, a.provider FROM sessions s JOIN agents a ON a.id = s.agent_id
     WHERE s.ended IS NULL AND s.exit_json IS NULL AND s.state NOT IN ('created', 'starting', 'cancelled', 'sleeping')`) as { session_id: string; runtime_epoch: number; state: string; ended: string | null; exit_json: string | null; provider: string }[])
    .filter((r) => isLive(r)).map((r) => ({ session_id: r.session_id, runtime_epoch: r.runtime_epoch, provider: r.provider })),
  "restart.session": (db, raw) => {
    const id = (raw as { session_id: string }).session_id;
    const row = db.get(
      `SELECT s.id AS session_id, s.epoch AS runtime_epoch, s.state, s.ended, s.exit_json, a.provider, a.provider_session_id,
         (SELECT e.payload_json FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.suspended'
            AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch ORDER BY e.seq DESC LIMIT 1) AS suspend_json
       FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = ?`, id) as { session_id: string; runtime_epoch: number; state: string; ended: string | null; exit_json: string | null; provider: string; provider_session_id: string | null; suspend_json: string | null } | undefined;
    if (row === undefined) return null;
    const suspend = row.suspend_json === null ? null : (JSON.parse(row.suspend_json) as { reason: SuspendReason; turn: TurnState });
    return {
      session_id: row.session_id, runtime_epoch: row.runtime_epoch, provider: row.provider, state: row.state,
      live: isLive(row) && row.ended === null && row.exit_json === null && !["created", "starting", "cancelled", "sleeping"].includes(row.state),
      conversation: row.provider_session_id !== null,
      suspend: suspend === null ? null : { reason: suspend.reason, turn: suspend.turn },
    };
  },
  // The PTY host's occupied slots as kairosd knows them: live generations plus spawns under way.
  "restart.live_count": (db) => (db.all(
    `SELECT s.state, s.ended, s.exit_json FROM sessions s WHERE s.ended IS NULL AND s.exit_json IS NULL AND s.state NOT IN ('created', 'cancelled', 'sleeping')`) as { state: string; ended: string | null; exit_json: string | null }[])
    .filter((r) => r.state === "starting" || isLive(r)).length,
};
