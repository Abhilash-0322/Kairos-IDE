// KAI-110 lane 1: typed wrappers for the development process (development.get and
// development.mutate, development.schema.json). Lane 4's Process view reads and edits the process
// through these; the pure queries (status, phase order, module gates) come from
// @kairos/domain/development. Mutations take a command_id minted once per user action (M15
// section 6.5), so runCommand in ../commands.ts can retry with the same id; build the body with
// developmentMutateBody and pass it to runCommand, or call mutateDevelopment directly.
// Refusals arrive as E_REFUSED with details.code (out_of_order_acceptance, unknown_module,
// unknown_step, missing_artifact, dependency_cycle, malformed_file, process_off) and Focus Queue's message;
// bad input as E_INVALID_ARGUMENT. Changes arrive as `development.updated` events on the
// project aggregate (payload: project_id, enabled, phase); re-read with getDevelopment.
import type { DevelopmentGetResponse, DevelopmentMutateResponse, DevelopmentOp } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";

export type { DevelopmentGetResponse, DevelopmentMutateResponse, DevelopmentOp };

/** The event kairosd appends after every development.json write that changed bytes. */
export const DEVELOPMENT_UPDATED_EVENT = "development.updated";

/** The E_REFUSED detail codes, matching @kairos/domain/development's DevelopmentErrorCode. */
export const DEVELOPMENT_REFUSAL_CODES = [
  "out_of_order_acceptance",
  "unknown_module",
  "unknown_step",
  "missing_artifact",
  "dependency_cycle",
  "malformed_file",
  "process_off",
] as const;

export function developmentGetBody(projectId: string): Record<string, unknown> {
  return { project_id: projectId };
}

export function developmentMutateBody(commandId: string, projectId: string, op: DevelopmentOp): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId, op };
}

/** The process (null when the project has none), artifacts, module files, and tickets; reconciles first. */
export async function getDevelopment(bridge: KairosBridge, projectId: string): Promise<DevelopmentGetResponse> {
  return (await bridge.ksp.call("development.get", developmentGetBody(projectId))) as DevelopmentGetResponse;
}

/** One receipted operation; answers the process after it and the receipt. */
export async function mutateDevelopment(bridge: KairosBridge, commandId: string, projectId: string, op: DevelopmentOp): Promise<DevelopmentMutateResponse> {
  return (await bridge.ksp.call("development.mutate", developmentMutateBody(commandId, projectId, op))) as DevelopmentMutateResponse;
}

// KAI-110 lane 4: the renderer's view of development.get and the wrappers for the other
// development methods (spec "KSP methods"): lane 2 owns the steward, contracts, guideline and
// project map methods, lane 5 the Focus Queue import. Lane 4 wrote these against the spec's
// shapes; until a lane lands its schema the renderer reads the answers leniently.
import type {
  AgentContractRole, AgentContractSignoff, DevelopmentModuleFileInfo, DevelopmentPhase, DevelopmentProcess, DevelopmentStewardRun, DevelopmentTicket,
} from "@kairos/domain/development";

/** One catalog document of the process, as development.get reports it. `file` is the project's own name, relative to project_dir. */
export type DevelopmentArtifactInfo = { artifact: string; file: string; step_id: string; exists: boolean; checked: boolean };

/** development.get typed with the domain's process, the shape the Process UI reads. */
export type DevelopmentGet = {
  project_id: string;
  process: DevelopmentProcess | null;
  project_dir: string;
  artifacts: DevelopmentArtifactInfo[];
  module_files: DevelopmentModuleFileInfo[];
  tickets: DevelopmentTicket[];
};

/** getDevelopment, read as the domain-typed view. */
export async function getDevelopmentView(bridge: KairosBridge, projectId: string): Promise<DevelopmentGet> {
  return (await getDevelopment(bridge, projectId)) as unknown as DevelopmentGet;
}

export type ContractState = "missing" | "unsigned" | "pending" | "live";
export type ContractStatus = {
  role: AgentContractRole;
  file: string;
  file_exists: boolean;
  draft_file: string;
  has_draft: boolean;
  state: ContractState;
  signoff?: AgentContractSignoff;
  lint: { text: string }[];
};
export type ContractsResponse = { contracts: ContractStatus[]; review_file?: string };

/** development.map's graph. Lane 2 owns the exact node fields; the renderer reads them leniently. */
export type MapTask = { id: string; title?: string; status?: string; phase?: string | null; step?: string | null; agents?: number };
export type MapGhost = { id?: string; title: string; phase?: string | null; step?: string | null };
export type MapEdge = { from: string; to: string };
export type ProjectMapResponse = { path: string; tasks: MapTask[]; ghosts: MapGhost[]; edges: MapEdge[] };

export type FqProject = { fq_project_id: string; name: string; task_prefix: string; repository_path: string; phase: DevelopmentPhase; links: number; modules: number };

export function syncBody(commandId: string, projectId: string): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId };
}

export async function stewardState(bridge: KairosBridge, projectId: string): Promise<{ running: boolean }> {
  return (await bridge.ksp.call("development.steward_state", { project_id: projectId })) as unknown as { running: boolean };
}

export async function getContracts(bridge: KairosBridge, projectId: string): Promise<ContractsResponse> {
  return (await bridge.ksp.call("development.contracts", { project_id: projectId })) as unknown as ContractsResponse;
}

export function contractSignBody(commandId: string, projectId: string, role: AgentContractRole, text: string, fromDraft: boolean): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId, role, text, ...(fromDraft ? { from_draft: true } : {}) };
}

export function contractRoleBody(commandId: string, projectId: string, role: AgentContractRole): Record<string, unknown> {
  return { command_id: commandId, project_id: projectId, role };
}

export async function getGuideline(bridge: KairosBridge, name: string): Promise<{ name: string; path: string; text: string }> {
  return (await bridge.ksp.call("development.guideline", { name })) as unknown as { name: string; path: string; text: string };
}

export async function listFqProjects(bridge: KairosBridge): Promise<FqProject[]> {
  return ((await bridge.ksp.call("development.fq_projects", {})) as unknown as { projects: FqProject[] }).projects;
}

export function importFqBody(commandId: string, fqProjectId: string, projectId?: string): Record<string, unknown> {
  return { command_id: commandId, fq_project_id: fqProjectId, ...(projectId !== undefined ? { project_id: projectId } : {}) };
}

export type { DevelopmentStewardRun };
