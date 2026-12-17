// KAI-104: an agent's live activity line (migration 0011 `activity`, `activity_at`), one phrase
// such as "creating pipeline filter…". It is an observation, not a label: `agent.activity` takes
// no expected revision and never bumps `agents.revision`, so a status write can never cause an
// agent.update rename conflict. A change appends one `agent.updated` event with
// `changed: { activity }` and `cause: "activity"`, so subscribers re-read the agent; an unchanged
// value is a receipted no-op with no write and no event (the same no-op rule as agent.update).
import { activityText } from "./agent-fields.js";
import { refuse } from "./errors.js";
import { isId } from "./ids.js";
import { getAgent, type AgentRow } from "./identity.js";
import { agentView, type AgentView } from "./queries.js";
import type { DomainTx } from "./tx.js";

/** `agent.activity`: `{ agent_id, text }` → the agent's view. No expected revision; no revision bump. */
export function setAgentActivity(tx: DomainTx, raw: unknown): AgentView {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  const args = raw as Record<string, unknown>;
  const agentId = args["agent_id"];
  if (!isId(agentId)) return refuse("E_INVALID_ARGUMENT", "agent_id must be a UUIDv7", { field: "agent_id" });
  if (!("text" in args)) return refuse("E_INVALID_ARGUMENT", "agent.activity requires text (a phrase, or null to clear)", { field: "text" });
  const text = activityText(args["text"]);
  const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  if (text === agent.activity) return agentView(tx, agent);
  const at = text === null ? null : tx.now();
  const next: AgentRow = { ...agent, activity: text, activity_at: at };
  tx.run("UPDATE agents SET activity = ?, activity_at = ? WHERE id = ?", text, at, agentId);
  tx.appendEvent("agent.updated", { type: "agent", id: agentId }, { agent_id: agentId, task_id: agent.task_id, changed: { activity: text }, revision: agent.revision, cause: "activity" });
  return agentView(tx, next);
}
