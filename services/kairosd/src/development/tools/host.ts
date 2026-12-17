// KAI-110 lane 2: kairosd's host for the development tools: projects, tasks, and agents from M5
// storage (identity queries and files.root), the steward and generator model calls on the
// placement provider, and usage rows under source `development` / `contract_generator`.
// Lane 1 owns the process store (../store.ts), module-file discovery (../module-files.ts), and
// the task facts (DevelopmentService.tickets); the daemon passes them in.
import { pathToFileURL } from "node:url";
import { PROJECT_ID_PATTERN } from "@kairos/context";
import { OPEN_TASK_STATUSES, type AgentView, type TaskView } from "@kairos/domain";
import {
  moduleFileDisplayTitle,
  type DevelopmentModuleFileInfo,
  type DevelopmentProcess,
  type DevelopmentTicket,
  type MapAgent,
} from "@kairos/domain/development";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "../../ksp/handlers.js";
import { FILES_ROOT_QUERY, type RootRow } from "../../files-api/store.js";
import type { ProviderCooldowns } from "../../core-agents/fallback.js";
import { readCoreSettings } from "../../core-agents/settings.js";
import type { ModelRun } from "../../core-agents/model-call.js";
import { runGeneratorTurn } from "./contracts.js";
import { mapAgent } from "./map.js";
import { createReceipted, invalid, type ReceiptStorage } from "./receipts.js";
import { createStewardCall, stewardEnabled, type ProcessStore } from "./steward.js";
import { createDevelopmentTools, type DevelopmentTools, type ToolsProject } from "./service.js";

const PAGE = 200;

/** The identity reads the tools use (storageIdentity in identity/index.ts). */
export interface ToolsIdentity {
  projectsAfter(after: string | null, limit: number): Promise<{ project_id: string; name: string }[]>;
  tasksAfter(projectId: string | null, after: string | null, limit: number): Promise<TaskView[]>;
  task(taskId: string): Promise<(TaskView & { agents: AgentView[] }) | null>;
}

/** A usage row in @kairos/analytics UsageEventInput's shape. */
export type ToolsUsageEvent = {
  id: string; ts: number; source: string; component: string; provider: string; model: string | null; run_id: string; scope: string | null;
  characters: number; actual_input_tokens?: number | null; actual_output_tokens?: number | null; cached_input_tokens?: number | null;
};

export interface DaemonToolsOptions {
  support: string;
  storage: ReceiptStorage;
  identity: ToolsIdentity;
  machineId: string | null;
  env: Record<string, string | undefined>;
  newId: () => string;
  recordUsage?: (event: ToolsUsageEvent) => void;
  /** Lane 1's DevelopmentStore. */
  store: ProcessStore;
  /** Lane 1's discoverModuleFiles. */
  discoverModuleFiles: (projectDir: string, repositoryPath: string | null, modules: DevelopmentProcess["modules"]) => Promise<DevelopmentModuleFileInfo[]>;
  /** Lane 1's DevelopmentService.tickets; default: the identity task list. */
  tickets?: (projectId: string) => Promise<DevelopmentTicket[]>;
  run?: ModelRun;
  resolve?: (provider: string) => string | null;
  /** Providers that refused lately, shared with the other core agents. */
  cooldowns?: ProviderCooldowns;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
}

async function allPages<T>(page: (after: string | null) => Promise<T[]>, key: (row: T) => string): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    const rows = await page(after);
    out.push(...rows);
    if (rows.length < PAGE) return out;
    after = key(rows[rows.length - 1]!);
  }
}

const OPEN = new Set<string>(OPEN_TASK_STATUSES);

export function createDaemonDevelopmentTools(options: DaemonToolsOptions): DevelopmentTools {
  const store = options.store;
  const now = options.now ?? Date.now;

  async function project(projectId: unknown): Promise<ToolsProject> {
    if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) return invalid("project_id must be a project id");
    const row = await options.storage.query<RootRow | null>(FILES_ROOT_QUERY, { kind: "repository", project_id: projectId, machine_id: options.machineId });
    if (row?.kind !== "repository" || row.project === null) return failWith(kspError("E_NOT_FOUND", `project ${projectId} does not exist`, { project_id: projectId }));
    const projects = await allPages((after) => options.identity.projectsAfter(after, PAGE), (p) => p.project_id);
    const name = projects.find((p) => p.project_id === projectId)?.name ?? projectId;
    return { id: projectId, name, repository: row.repository?.primary_path ?? null };
  }

  const tasks = (projectId: string) => allPages((after) => options.identity.tasksAfter(projectId, after, PAGE), (t) => t.task_id);

  async function tickets(projectId: string): Promise<DevelopmentTicket[]> {
    const rows = (await tasks(projectId)).sort((a, b) => (a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.task_id < b.task_id ? -1 : 1));
    return rows.map((t) => ({ id: t.key.toUpperCase(), title: t.title, summary: t.summary ?? "", status: t.status, isOpen: OPEN.has(t.status), updatedAt: t.updated_at }));
  }

  async function agents(projectId: string): Promise<Record<string, MapAgent[]>> {
    const out: Record<string, MapAgent[]> = {};
    for (const t of await tasks(projectId)) {
      const view = await options.identity.task(t.task_id);
      if (view !== null && view.agents.length > 0) out[t.key.toUpperCase()] = view.agents.map(mapAgent);
    }
    return out;
  }

  const record = (source: string) => (event: Omit<ToolsUsageEvent, "id" | "ts" | "source">) =>
    options.recordUsage?.({ id: options.newId(), ts: now(), source, ...event });

  return createDevelopmentTools({
    support: options.support,
    store,
    project,
    projectIds: async () => (await allPages((after) => options.identity.projectsAfter(after, PAGE), (p) => p.project_id)).map((p) => p.project_id),
    tickets: options.tickets ?? tickets,
    agents,
    moduleFiles: async (p, dir, process) => (await options.discoverModuleFiles(dir, p.repository, process.modules))
      .map((f) => ({ fileName: f.file, displayTitle: moduleFileDisplayTitle(f.module_id, f.title), oneLine: f.one_line, url: pathToFileURL(f.path).href, moduleID: f.module_id ?? null })),
    receipted: createReceipted(options.storage, now),
    stewardCall: createStewardCall({
      support: options.support, env: options.env, newId: options.newId, now,
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      ...(options.cooldowns === undefined ? {} : { cooldowns: options.cooldowns }),
      ...(options.recordUsage === undefined ? {} : { recordUsage: (event) => options.recordUsage!(event) }),
    }),
    generatorTurn: (prompt, readable) => runGeneratorTurn(prompt, readable, {
      provider: readCoreSettings(options.support)["placement.provider"], env: options.env, runId: options.newId(),
      ...(options.run === undefined ? {} : { run: options.run }),
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      recordUsage: (event) => record("contract_generator")(event),
    }),
    stewardEnabled: () => stewardEnabled(options.support),
    backgroundSteward: options.env["KAIROS_DEVELOPMENT_STEWARD"] !== "0",
    now,
    ...(options.trace === undefined ? {} : { trace: options.trace }),
  });
}
