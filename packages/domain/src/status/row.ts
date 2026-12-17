// The `observations` row (M5 section 4.2): the indexed columns, and the rest of an M8 section 8.1
// observation in `payload_json`. `expires_at` null means "never by time while the process lives".
import type { Observation } from "./resolve.js";

export interface ObservationRow {
  id: string;
  agent_id: string;
  source: string;
  observed_at: number;
  expires_at: number | null;
  payload_json: string;
}

export function observationRow(id: string, agentId: string, obs: Observation): ObservationRow {
  const { observation_id: _id, source, observed_at, expires_at, ...rest } = obs;
  return { id, agent_id: agentId, source, observed_at, expires_at, payload_json: JSON.stringify(rest) };
}

export function observationFromRow(row: ObservationRow): Observation {
  const rest = JSON.parse(row.payload_json) as Omit<Observation, "observation_id" | "source" | "observed_at" | "expires_at">;
  return { ...rest, observation_id: row.id, source: row.source as Observation["source"], observed_at: row.observed_at, expires_at: row.expires_at };
}
