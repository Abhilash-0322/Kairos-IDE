// kairosd's identity store over M5 storage (KAI-034, outline 1.3). KAI-033 swaps the test-only
// seed (src/ksp/test-identity.ts) for this. It reads through the storage reader worker, so every
// method is async; the KSP Identity handlers may return promises (ksp/handlers.ts Handler).
// Writes go through storage.command with the handler names in DOMAIN_HANDLER_MODULE:
// project.create, project.add_repository, task.create, task.update, agent.report_stage,
// agent.bind_provider_identity, session.apply_trigger. Domain refusals keep their E_* code
// across the worker; storage's own S_* codes map through STORAGE_CODES[code].ksp.
import { DOMAIN_HANDLER_MODULE, type AgentView, type TaskView, type TraceReport } from "@kairos/domain";

/** The part of @kairos/storage's Storage this module reads through. */
export interface StorageReader {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** Pass these in openStorage's `handlerModules` so both workers load M8's handlers and reads. */
export const IDENTITY_HANDLER_MODULES: readonly string[] = [DOMAIN_HANDLER_MODULE];

/** KAI-110 lane 3: task_prefix (migration 0013), null for a project made before the wizard. */
export type ProjectView = { project_id: string; name: string; task_prefix?: string | null };
export type TaskWithAgents = TaskView & { agents: AgentView[] };

export interface IdentityStore {
  /** Projects with `project_id` strictly greater than `after`, ascending, at most `limit`. */
  projectsAfter(after: string | null, limit: number): Promise<ProjectView[]>;
  /** `task.list` (P-1): tasks with `task_id` strictly greater than `after`, ascending, optionally one project's. */
  tasksAfter(projectId: string | null, after: string | null, limit: number): Promise<TaskView[]>;
  task(taskId: string): Promise<TaskWithAgents | null>;
  agent(agentId: string): Promise<AgentView | null>;
  /** M8-C3's B4 trace suite over the live database. */
  trace(): Promise<TraceReport>;
}

export function storageIdentity(storage: StorageReader): IdentityStore {
  return {
    projectsAfter: (after, limit) => storage.query<ProjectView[]>("project.list", { after, limit }),
    tasksAfter: (projectId, after, limit) => storage.query<TaskView[]>("task.list", { project_id: projectId, after, limit }),
    task: (taskId) => storage.query<TaskWithAgents | null>("task.get", { task_id: taskId }),
    agent: (agentId) => storage.query<AgentView | null>("agent.get", { agent_id: agentId }),
    trace: () => storage.query<TraceReport>("trace.task_ids"),
  };
}
