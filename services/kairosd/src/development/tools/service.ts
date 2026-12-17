// KAI-110 lane 2: the KSP side of the development tools: development.guideline,
// development.sync, development.steward_state, development.contracts, development.contract_sign,
// development.contract_revoke, development.contract_discard_draft, development.contract_generate,
// and development.map. Every mutation takes a command_id and is receipted (effect first, then the
// receipt; receipts.ts). Refusals answer E_REFUSED with details.code; symlinked project files
// answer E_PATH_SYMLINK. The background steward runs through the same pass as development.sync.
import { join } from "node:path";
import { kspError, type Role } from "@kairos/ksp/ksp";
import {
  CONTRACT_ROLES_ORDER,
  contractRoleForLaunch,
  DevelopmentProcessError,
  GUIDELINE_DIRECTORY_NAME,
  GUIDELINE_TEXTS,
  type AgentContractRole,
  type DevelopmentProcess,
  type DevelopmentTicket,
  type MapAgent,
  type MapModuleFile,
} from "@kairos/domain/development";
import { failWith, KspFailure } from "../../ksp/handlers.js";
import { contractLines, ContractError, discardContractDraft, generateContracts, listContracts, revokeContract, signContract } from "./contracts.js";
import { installGuidelines, RedirectedPathError } from "./files.js";
import { buildMap, writeMap } from "./map.js";
import { invalid, type Receipted } from "./receipts.js";
import { createStewardScheduler, NoEnabledProcess, type ProcessStore, type StewardCall, type StewardScheduler } from "./steward.js";

export interface ToolsProject {
  id: string;
  name: string;
  repository: string | null;
}

export interface DevelopmentToolsHost {
  support: string;
  store: ProcessStore;
  /** Validates `project_id` and finds the project: E_INVALID_ARGUMENT or E_NOT_FOUND as KSP failures. */
  project(projectId: unknown): Promise<ToolsProject>;
  /** Every project, for the background steward. */
  projectIds(): Promise<string[]>;
  tickets(projectId: string): Promise<DevelopmentTicket[]>;
  /** Each task's agents as the map shows them, keyed by uppercase task key. */
  agents(projectId: string): Promise<Record<string, MapAgent[]>>;
  moduleFiles(project: ToolsProject, projectDir: string, process: DevelopmentProcess): Promise<MapModuleFile[]>;
  receipted: Receipted;
  stewardCall: StewardCall;
  generatorTurn(prompt: string, readable: { workspace: string; directories: string[]; documents?: { path: string; text: string }[] }): Promise<{ text: string; model: string }>;
  /** Settings: the background steward switch (`development.steward`). */
  stewardEnabled(): boolean;
  /** False keeps the background loop from starting (KAIROS_DEVELOPMENT_STEWARD=0, test isolation); development.sync still runs. */
  backgroundSteward?: boolean;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
}

export interface DevelopmentTools {
  guideline(body: Record<string, unknown>): Promise<object>;
  sync(body: Record<string, unknown>, role: Role): Promise<object>;
  stewardState(body: Record<string, unknown>): Promise<object>;
  contracts(body: Record<string, unknown>): Promise<object>;
  contractSign(body: Record<string, unknown>, role: Role): Promise<object>;
  contractRevoke(body: Record<string, unknown>, role: Role): Promise<object>;
  contractDiscardDraft(body: Record<string, unknown>, role: Role): Promise<object>;
  contractGenerate(body: Record<string, unknown>, role: Role): Promise<object>;
  map(body: Record<string, unknown>, role: Role): Promise<object>;
  /** The signed contract lines a launch carries for its role; null when nothing is signed. Never throws. */
  launchContract(projectId: string | null, launchRole: string | null | undefined): Promise<{ text: string; inlinedCharacters: number; role: AgentContractRole; cli: string | null } | null>;
  readonly steward: StewardScheduler;
  start(): void;
  stop(): void;
}

const refused = (code: string, message: string, details: Record<string, unknown> = {}): never => failWith(kspError("E_REFUSED", message, { code, ...details }));

/** Maps a tools or store error to its KSP answer; anything else propagates. */
export function toolsFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof NoEnabledProcess) return refused("process_off", error.message);
  if (error instanceof ContractError) return refused(error.code, error.message, error.file === null ? {} : { file: error.file });
  if (error instanceof DevelopmentProcessError) return refused(error.code, error.message, { ...error.detail });
  if (error instanceof RedirectedPathError || (error as Error | null)?.name === "DevelopmentStorageRedirected") {
    return failWith(kspError("E_PATH_SYMLINK", (error as Error).message));
  }
  throw error;
}

const roleOf = (value: unknown): AgentContractRole =>
  (CONTRACT_ROLES_ORDER as readonly unknown[]).includes(value) ? (value as AgentContractRole) : invalid("role must be engineering or orchestrator");

export function createDevelopmentTools(host: DevelopmentToolsHost): DevelopmentTools {
  const now = host.now ?? Date.now;
  const trace = host.trace ?? (() => {});
  const iso = () => new Date(now()).toISOString();
  let guidelinesDir: string | null = null;
  const guidelines = () => (guidelinesDir ??= installGuidelines(host.support));

  const steward = createStewardScheduler({
    store: host.store,
    projectIds: () => host.projectIds(),
    projectName: async (id) => (await host.project(id)).name,
    tickets: (id) => host.tickets(id),
    call: host.stewardCall,
    enabled: () => host.stewardEnabled(),
    now,
    trace,
  });

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      return toolsFailure(error);
    }
  }

  async function enabledProcess(project: ToolsProject, message: string): Promise<DevelopmentProcess> {
    const process = await host.store.load(project.id);
    if (process === null || !process.enabled) throw new NoEnabledProcess(message);
    return process;
  }

  const contractsOf = async (project: ToolsProject) => listContracts(host.store.projectDir(project.id), await host.store.load(project.id));

  return {
    steward,

    async guideline(body) {
      const name = body["name"];
      if (typeof name !== "string" || name === "") return invalid("name must be a guideline file name");
      if (!Object.hasOwn(GUIDELINE_TEXTS, name)) return failWith(kspError("E_NOT_FOUND", `no guideline named ${name.slice(0, 80)}`, { name: name.slice(0, 80) }));
      return guarded(async () => {
        const directory = guidelines();
        return { name, path: join(directory, name), text: GUIDELINE_TEXTS[name]! };
      });
    },

    async sync(body, role) {
      const project = await host.project(body["project_id"]);
      if (!host.stewardEnabled()) return refused("steward_off", "The development steward is off in Settings.");
      return host.receipted("development.sync", body, ["project_id"], role, () => guarded(async () => {
        await enabledProcess(project, `${project.name} has no enabled development process.`);
        const process = await steward.sync(project.id);
        return { process, steward: process.steward! };
      }));
    },

    async stewardState(body) {
      const project = await host.project(body["project_id"]);
      return { running: steward.running(project.id) };
    },

    async contracts(body) {
      const project = await host.project(body["project_id"]);
      return guarded(() => contractsOf(project));
    },

    async contractSign(body, role) {
      const project = await host.project(body["project_id"]);
      const contractRole = roleOf(body["role"]);
      const text = body["text"];
      if (typeof text !== "string") return invalid("text must be the contract text the owner read");
      const fromDraft = body["from_draft"] ?? false;
      if (typeof fromDraft !== "boolean") return invalid("from_draft must be true or false");
      return host.receipted("development.contract_sign", body, ["project_id", "role", "text", "from_draft"], role, () => guarded(async () => {
        await signContract(host.store, project.id, contractRole, text, fromDraft, iso());
        return contractsOf(project);
      }));
    },

    async contractRevoke(body, role) {
      const project = await host.project(body["project_id"]);
      const contractRole = roleOf(body["role"]);
      return host.receipted("development.contract_revoke", body, ["project_id", "role"], role, () => guarded(async () => {
        await revokeContract(host.store, project.id, contractRole);
        return contractsOf(project);
      }));
    },

    async contractDiscardDraft(body, role) {
      const project = await host.project(body["project_id"]);
      const contractRole = roleOf(body["role"]);
      return host.receipted("development.contract_discard_draft", body, ["project_id", "role"], role, () => guarded(async () => {
        discardContractDraft(host.store.projectDir(project.id), contractRole);
        return contractsOf(project);
      }));
    },

    async contractGenerate(body, role) {
      const project = await host.project(body["project_id"]);
      return host.receipted("development.contract_generate", body, ["project_id"], role, () => guarded(async () => {
        const projectDir = host.store.projectDir(project.id);
        const result = await generateContracts({
          projectName: project.name, projectDir, repository: project.repository, process: await host.store.load(project.id),
          turn: (prompt, readable) => host.generatorTurn(prompt, readable), now: now(),
        });
        trace("development.contract_generate", { project_id: project.id, model: result.model, files: result.files.length });
        return { ...(await contractsOf(project)), files: result.files, review_file: result.review_file, model: result.model };
      }));
    },

    async map(body, role) {
      const project = await host.project(body["project_id"]);
      return host.receipted("development.map", body, ["project_id"], role, () => guarded(async () => {
        const process = await enabledProcess(project, `${project.name} has no enabled development process, so it has no project map.`);
        const projectDir = host.store.projectDir(project.id);
        const [tickets, agents, moduleFiles] = await Promise.all([
          host.tickets(project.id), host.agents(project.id), host.moduleFiles(project, projectDir, process),
        ]);
        const map = buildMap({ projectId: project.id, projectName: project.name, projectDir, process, tickets, agents, moduleFiles, now: now() });
        const written = writeMap(projectDir, map);
        return { path: written.path, tasks: written.tasks, ghosts: written.ghosts, documents: written.documents, edges: written.edges, written: written.written };
      }));
    },

    async launchContract(projectId, launchRole) {
      if (projectId === null) return null;
      try {
        const role = contractRoleForLaunch(launchRole);
        const projectDir = host.store.projectDir(projectId);
        const lines = contractLines(projectDir, await host.store.load(projectId), role);
        return lines === null ? null : { text: lines.lines.join("\n"), inlinedCharacters: lines.inlinedCharacters, role, cli: lines.cli };
      } catch (error) {
        trace("development.contract_injection_failed", { project_id: projectId, error: (error as Error).message });
        return null;
      }
    },

    start() {
      try {
        guidelines();
      } catch (error) {
        trace("development.guidelines_install_failed", { error: (error as Error).message, directory: join(host.support, GUIDELINE_DIRECTORY_NAME) });
      }
      if (host.backgroundSteward !== false) steward.start();
      else trace("development.steward_background_off", { reason: "KAIROS_DEVELOPMENT_STEWARD=0" });
    },
    stop: () => steward.stop(),
  };
}
