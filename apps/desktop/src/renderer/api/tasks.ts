// KAI-091 contract: typed wrappers for the Lane 1 task and project API.
// Lane 3 owns this file. Mutations take a command_id minted once per user
// action (M15 section 6.5); runCommand in ../commands.ts handles retries, so
// the rail builds bodies with the *Body helpers and passes them to runCommand.
import type { AgentView, TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";

export type TaskPriority = "critical" | "high" | "medium" | "low";
/** TaskView plus the KAI-091 additive fields (optional until Lane 1 lands in the schema types). */
export type QueueTask = TaskView & { summary?: string | null; priority?: TaskPriority; pinned?: boolean; archived?: boolean; created_at?: string; updated_at?: string; key?: string | null };

export type TaskChanges = { title?: string; status?: string; summary?: string | null; priority?: TaskPriority; pinned?: boolean; archived?: boolean; order_key?: string };
export type NewTaskFields = { title: string; summary?: string | null; priority?: TaskPriority; key?: string };

export function createTaskBody(commandId: string, projectId: string, fields: NewTaskFields): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId, ...fields };
}

export function updateTaskBody(commandId: string, taskId: string, expectedRevision: number, changes: TaskChanges): Record<string, unknown> {
  return { command_id: commandId, task_id: taskId, expected_revision: expectedRevision, ...changes };
}

export function createProjectBody(commandId: string, name: string): Record<string, unknown> {
  return { command_id: commandId, name, settings_scope: null };
}

export function addRepositoryBody(commandId: string, projectId: string, path: string, integrationRef = "refs/heads/main"): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId, path, integration_ref: integrationRef };
}

export async function createTask(bridge: KairosBridge, commandId: string, projectId: string, fields: NewTaskFields): Promise<Record<string, unknown>> {
  return bridge.ksp.call("task.create", createTaskBody(commandId, projectId, fields));
}

export async function updateTask(bridge: KairosBridge, commandId: string, taskId: string, expectedRevision: number, changes: TaskChanges): Promise<{ task: QueueTask }> {
  return (await bridge.ksp.call("task.update", updateTaskBody(commandId, taskId, expectedRevision, changes))) as { task: QueueTask };
}

export async function createProject(bridge: KairosBridge, commandId: string, name: string): Promise<Record<string, unknown>> {
  return bridge.ksp.call("project.create", createProjectBody(commandId, name));
}

export async function addRepository(bridge: KairosBridge, commandId: string, projectId: string, path: string, integrationRef = "refs/heads/main"): Promise<Record<string, unknown>> {
  return bridge.ksp.call("project.add_repository", addRepositoryBody(commandId, projectId, path, integrationRef));
}

/** KAI-091 Wave 2 (Lane 10): AgentView gains title, description, and revision (optional until Lane 10 lands). */
export type QueueAgent = AgentView & { title?: string | null; description?: string | null; revision?: number; resolution?: AgentResolution | null; resolved_at?: string | null };
/** KAI-125: how the user finished an agent (agent.update `resolution`); null reopens it. */
export type AgentResolution = "completed" | "closed" | "archived";
/** KAI-236: `role` appoints or removes the task's orchestrator; `role_from` is the agent that hands it over. */
export type AgentChanges = { title?: string; description?: string | null; resolution?: AgentResolution | null; role?: "orchestrator" | "engineering"; role_from?: string };
export const AGENT_TITLE_MAX = 80;
export const AGENT_DESCRIPTION_MAX = 200;

export function updateAgentBody(commandId: string, agentId: string, expectedRevision: number, changes: AgentChanges): Record<string, unknown> {
  return { command_id: commandId, agent_id: agentId, expected_revision: expectedRevision, ...changes };
}

/** session.create's optional naming fields: sent only when filled, so a daemon without them still launches. */
export function agentNaming(title: string, description: string): { title?: string; description?: string } {
  const t = title.trim().slice(0, AGENT_TITLE_MAX);
  const d = description.trim().slice(0, AGENT_DESCRIPTION_MAX);
  return { ...(t !== "" ? { title: t } : {}), ...(d !== "" ? { description: d } : {}) };
}
