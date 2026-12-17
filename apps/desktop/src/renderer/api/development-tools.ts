// KAI-110 lane 2: the desktop's side of the development tools (development-tools.schema.json): the
// background steward (sync now, whether a pass is running, and its Settings switch), role-scoped
// agent contracts (list, sign off the exact text read, revoke, discard a draft, generate drafts),
// the bundled planning guidelines, and the project map. Every mutation mints its command_id here.
import type { KairosBridge } from "../bridge.js";
import { uuidv7 } from "../uuid.js";

export type AgentContractRole = "engineering" | "orchestrator";
/** missing: no file; unsigned: a file nobody signed (never injected); pending: the file changed since sign-off; live: signed and current. */
export type AgentContractState = "missing" | "unsigned" | "pending" | "live";
export type AgentContractSignoff = { sha256: string; signedAt: string; signedBy: string; text: string };
export type AgentContractListing = {
  role: AgentContractRole;
  file: string;
  file_exists: boolean;
  draft_file: string;
  has_draft: boolean;
  state: AgentContractState;
  signoff?: AgentContractSignoff;
  lint: { text: string }[];
};
export type ContractsView = { contracts: AgentContractListing[]; review_file?: string };
export type Receipt = { command_id: string; type: string; input_hash: string; committed_at: string; replayed: boolean };
export type StewardRun = { signature: string; ranAt: string; model?: string; error?: string; summary?: string };
export type MapResult = { path: string; tasks: number; ghosts: number; documents?: number; edges: number; written?: boolean; receipt: Receipt };

/** Settings › the background steward switch; kairosd reads an absent key as on. */
export const STEWARD_SETTING = "development.steward";
export const stewardEnabled = (settings: Record<string, unknown> | null | undefined): boolean => settings?.[STEWARD_SETTING] !== false;

export async function guideline(bridge: KairosBridge, name: string): Promise<{ name: string; path: string; text: string }> {
  return await bridge.ksp.call("development.guideline", { name }) as { name: string; path: string; text: string };
}

/** One steward pass now. Refused with E_REFUSED (details.code steward_off or process_off). */
export async function syncDevelopment(bridge: KairosBridge, projectId: string): Promise<{ process: Record<string, unknown>; steward: StewardRun; receipt: Receipt }> {
  return await bridge.ksp.call("development.sync", { command_id: uuidv7(), project_id: projectId }) as { process: Record<string, unknown>; steward: StewardRun; receipt: Receipt };
}

export async function stewardRunning(bridge: KairosBridge, projectId: string): Promise<boolean> {
  return ((await bridge.ksp.call("development.steward_state", { project_id: projectId })) as { running: boolean }).running;
}

export async function loadContracts(bridge: KairosBridge, projectId: string): Promise<ContractsView> {
  return await bridge.ksp.call("development.contracts", { project_id: projectId }) as ContractsView;
}

/** Signs exactly `text`, which must still be what the file (or, with fromDraft, the draft) holds. */
export async function signContract(bridge: KairosBridge, projectId: string, role: AgentContractRole, text: string, fromDraft = false): Promise<ContractsView & { receipt: Receipt }> {
  return await bridge.ksp.call("development.contract_sign", { command_id: uuidv7(), project_id: projectId, role, text, from_draft: fromDraft }) as ContractsView & { receipt: Receipt };
}

export async function revokeContract(bridge: KairosBridge, projectId: string, role: AgentContractRole): Promise<ContractsView & { receipt: Receipt }> {
  return await bridge.ksp.call("development.contract_revoke", { command_id: uuidv7(), project_id: projectId, role }) as ContractsView & { receipt: Receipt };
}

export async function discardContractDraft(bridge: KairosBridge, projectId: string, role: AgentContractRole): Promise<ContractsView & { receipt: Receipt }> {
  return await bridge.ksp.call("development.contract_discard_draft", { command_id: uuidv7(), project_id: projectId, role }) as ContractsView & { receipt: Receipt };
}

/** One read-only model turn (up to 10 minutes); writes drafts beside existing files and contract-review.md. */
export async function generateContracts(bridge: KairosBridge, projectId: string): Promise<ContractsView & { files: string[]; review_file: string; model: string; receipt: Receipt }> {
  return await bridge.ksp.call("development.contract_generate", { command_id: uuidv7(), project_id: projectId }) as ContractsView & { files: string[]; review_file: string; model: string; receipt: Receipt };
}

/** Rebuilds <support>/projects/<id>/project-map.html. Refused (process_off) with no enabled process. */
export async function buildProjectMap(bridge: KairosBridge, projectId: string): Promise<MapResult> {
  return await bridge.ksp.call("development.map", { command_id: uuidv7(), project_id: projectId }) as MapResult;
}
