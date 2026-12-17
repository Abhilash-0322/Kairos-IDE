// KAI-091 lane 10: an agent's human label (M8 section 3 table: `title`, `description` are
// labels and may change). `agent.update` follows `task.update`'s rules (section 5.1): the
// expected revision is required, every value is validated before the first write, an update
// whose values all equal the row is a no-op (checked and receipted, no revision bump, no
// event), and an accepted change bumps the revision and appends one `agent.updated` event in
// the same transaction.
// KAI-125: `resolution` ("completed", "closed", "archived", or null to reopen) is a user label
// under the same rules. kairosd stamps `resolved_at` (RFC 3339) whenever the resolution changes
// to a non-null value and clears it with null; the event's `changed` carries both.
// KAI-236: `role` ("orchestrator" or "engineering") appoints the agent or takes the role away, and
// `role_from` names the agent that hands it over in the same transaction (agent-role.ts).
import { agentLabel } from "./agent-label.js";
import { refuse } from "./errors.js";
import { isId } from "./ids.js";
import { getAgent, type AgentRow } from "./identity.js";
import { applyRoleChange, roleChange } from "./agent-role.js";
import { agentView, type AgentView } from "./queries.js";
import type { DomainTx } from "./tx.js";

/** The resolutions agent.update accepts (KAI-125); null reopens the agent. */
export const AGENT_RESOLUTIONS = ["completed", "closed", "archived"] as const;
export type AgentResolution = (typeof AGENT_RESOLUTIONS)[number];
const isAgentResolution = (value: unknown): value is AgentResolution => (AGENT_RESOLUTIONS as readonly unknown[]).includes(value);

/** `agent.update`: `{ agent_id, title?, description?, resolution?, role?, role_from? }` with `expected_revision` in the command meta. */
export function updateAgent(tx: DomainTx, raw: unknown): AgentView {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  const args = raw as Record<string, unknown>;
  const agentId = args["agent_id"];
  if (!isId(agentId)) return refuse("E_INVALID_ARGUMENT", "agent_id must be a UUIDv7", { field: "agent_id" });
  const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  if (tx.commandMeta?.expected_revision === undefined) {
    refuse("E_INVALID_ARGUMENT", "agent.update requires expected_revision", { field: "expected_revision" });
  }
  const revision = tx.expectRevision("agents", agentId);
  const title = agentLabel(args, "title");
  const description = agentLabel(args, "description");
  const resolution = args["resolution"];
  if (resolution !== undefined && resolution !== null && !isAgentResolution(resolution)) {
    refuse("E_INVALID_ARGUMENT", `resolution must be null or one of ${AGENT_RESOLUTIONS.join(", ")}`, { field: "resolution" });
  }
  const role = roleChange(tx, agent, args);
  if (title === undefined && description === undefined && resolution === undefined && role === null) refuse("E_INVALID_ARGUMENT", "agent.update names no field to change");
  const changes: { title?: string | null; description?: string | null; resolution?: AgentResolution | null; resolved_at?: string | null } = {};
  if (title !== undefined && title !== agent.title) changes.title = title;
  if (description !== undefined && description !== agent.description) changes.description = description;
  const now = tx.now();
  if (resolution !== undefined && resolution !== (agent.resolution ?? null)) {
    changes.resolution = resolution as AgentResolution | null;
    changes.resolved_at = resolution === null ? null : new Date(now).toISOString();
  }
  // Same no-op rule as task.update (KAI-091 lane 1 review): nothing written, nothing emitted.
  if (Object.keys(changes).length === 0) return agentView(tx, role === null ? agent : applyRoleChange(tx, agent, role));
  const next: AgentRow = { ...agent, ...changes, revision: revision + 1, updated_at: now };
  tx.run("UPDATE agents SET title = ?, description = ?, resolution = ?, resolved_at = ?, revision = ?, updated_at = ? WHERE id = ?",
    next.title, next.description, next.resolution ?? null, next.resolved_at ?? null, next.revision, now, agentId);
  tx.appendEvent("agent.updated", { type: "agent", id: agentId }, { agent_id: agentId, task_id: agent.task_id, changed: changes, revision: next.revision, cause: "update" });
  return agentView(tx, role === null ? next : applyRoleChange(tx, next, role));
}
