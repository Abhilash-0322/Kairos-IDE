// The one live session of an agent that kairosd may type into (M8 section 6.1). Runs inside the storage workers.
import type { DomainQueryDb } from "@kairos/domain";
import { SCHEDULE_LIVE_SESSION_STATES } from "@kairos/domain/schedule";

export interface LiveSession { id: string; epoch: number; runtime_id: string; state: string; workspace_path: string | null }

/** The agent's current live session, with its workspace path; null when none is live. */
export function liveSession(db: DomainQueryDb, agentId: string): LiveSession | null {
  const live = SCHEDULE_LIVE_SESSION_STATES.map(() => "?").join(", ");
  return (db.get(
    `SELECT s.id, s.epoch, s.runtime_id, s.state, w.immutable_path AS workspace_path FROM sessions s LEFT JOIN workspaces w ON w.id = s.workspace_id
     WHERE s.agent_id = ? AND s.state IN (${live}) AND s.terminating = 0 AND s.ended IS NULL AND s.exit_json IS NULL
     ORDER BY s.updated_at DESC, s.id DESC LIMIT 1`,
    agentId, ...SCHEDULE_LIVE_SESSION_STATES,
  ) as LiveSession | undefined) ?? null;
}
