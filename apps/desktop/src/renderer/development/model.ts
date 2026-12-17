// KAI-110 lane 4: the renderer's development-process store for the selected
// project. One instance per ListModel (per window), shared by the queue
// rail's phase order, the full-screen Process panel, the document viewer's
// review bar, and the task-card hooks. It reads development.get (kairosd
// reconciles before answering) and re-reads on development.updated for its
// project, on task events (status moves linked steps), and on reload. It
// never polls. Every mutation is a user action with one command_id
// (runCommand, M15 section 6.5); a refusal (E_REFUSED with Focus Queue's text)
// shows in the tab with Dismiss, like Focus Queue's developmentProcessError.
import { useSyncExternalStore } from "react";
import type { AgentContractRole } from "@kairos/domain/development";
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { runCommand, type CommandPhase } from "../commands.js";
import { eventMeaning, type ListModel } from "../load.js";
import { isAppProject } from "@kairos/domain/project-rules";
import {
  contractRoleBody, contractSignBody, developmentMutateBody, getContracts, getDevelopmentView, importFqBody, listFqProjects, stewardState, syncBody,
  type ContractsResponse, type DevelopmentGet, type DevelopmentOp, type FqProject, type ProjectMapResponse,
} from "../api/development.js";

/** KAI-187: the project whose development process the shown queue reads; All, the app-scope project, has none. */
export const processProjectOf = (selectedProjectId: string | null): string | null => (isAppProject(selectedProjectId) ? null : selectedProjectId);

export type DevelopmentSnapshot = {
  projectId: string | null;
  phase: "idle" | "loading" | "ready" | "failed";
  data: DevelopmentGet | null;
  /** Why the last development.get failed. */
  error: string | null;
  /** A refused or failed edit, shown with Dismiss (Focus Queue's developmentProcessError). */
  message: string | null;
  /** The running edit's label ("Saving…"); edits wait for it. */
  busy: string | null;
  /** null until read, or when lane 2's development.contracts is unavailable. */
  contracts: ContractsResponse | null;
  stewardRunning: boolean;
  generating: boolean;
  /** Focus Queue projects with an enabled process (lane 5); empty when the method is unavailable. */
  fqProjects: FqProject[];
};

const IDLE: DevelopmentSnapshot = {
  projectId: null, phase: "idle", data: null, error: null, message: null, busy: null,
  contracts: null, stewardRunning: false, generating: false, fqProjects: [],
};

/** A method another lane has not landed yet: the UI hides its part instead of erroring. */
export function isUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  const message = String((error as { message?: unknown })?.message ?? "");
  return code === "E_UNKNOWN_TYPE" || code === "E_IPC_DENIED" || /E_UNKNOWN_TYPE|E_IPC_DENIED|not on the desktop allowlist/.test(message);
}

/** The user-facing text of a failed command: the message alone for a refusal or bad input, else code and message. */
export function failureText(message: string): string {
  // E_REFUSED carries Focus Queue's text; E_INVALID_ARGUMENT (duplicate module, path outside the project) its own.
  const match = /^E_(REFUSED|INVALID_ARGUMENT): /.exec(message);
  return match === null ? message : message.slice(match[0].length);
}

/** Task events that can move a linked step or the ticket facts. */
const TASK_EVENT = /^(task\.|agent\.created)/;

export type DevelopmentModelOptions = {
  /** Test hook: run a re-read now instead of on the next microtask. */
  schedule?: (run: () => void) => void;
  /** Test hook for runCommand's minted id. */
  mintId?: () => string;
};

export class DevelopmentModel {
  private state: DevelopmentSnapshot = IDLE;
  private readonly listeners = new Set<(s: DevelopmentSnapshot) => void>();
  private offs: (() => void)[] = [];
  private started = false;
  private readGeneration = 0;
  private rereadQueued = false;

  private readonly bridge: KairosBridge;
  private readonly list: ListModel;
  private readonly options: DevelopmentModelOptions;

  constructor(bridge: KairosBridge, list: ListModel, options: DevelopmentModelOptions = {}) {
    this.bridge = bridge;
    this.list = list;
    this.options = options;
  }

  get current(): DevelopmentSnapshot { return this.state; }

  /** The first subscriber starts it: follow the selected project and listen for events. */
  subscribe(listener: (s: DevelopmentSnapshot) => void): () => void {
    this.listeners.add(listener);
    this.start();
    return () => { this.listeners.delete(listener); };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.offs.push(this.list.subscribe(() => this.follow()));
    this.offs.push(this.bridge.ksp.onEvent((msg) => this.handleMessage(msg)));
    this.follow();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.listeners.clear();
    this.started = false;
  }

  private patch(next: Partial<DevelopmentSnapshot>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener(this.state);
  }

  /** Switches to the list's selected project; a new project reads fresh. */
  private follow(): void {
    const id = processProjectOf(this.list.current.selectedProjectId);
    if (id === this.state.projectId) return;
    this.readGeneration += 1;
    this.state = { ...IDLE, projectId: id };
    for (const listener of this.listeners) listener(this.state);
    if (id !== null) void this.refresh();
  }

  handleMessage(msg: LoadMessage): void {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    if (msg.kind === "reload_required") { this.queueReread(); return; }
    const { type, payload } = eventMeaning(msg);
    if (type === "development.updated") {
      if (payload["project_id"] === projectId) this.queueReread();
      return;
    }
    // task.updated carries no project_id; a re-read is one query, so any task event of a shown task re-reads.
    if (TASK_EVENT.test(type)) {
      const key = payload["project_id"];
      if (key === undefined || key === projectId) this.queueReread();
    }
  }

  private queueReread(): void {
    if (this.rereadQueued) return;
    this.rereadQueued = true;
    const run = () => { this.rereadQueued = false; void this.refresh(); };
    (this.options.schedule ?? ((r) => queueMicrotask(r)))(run);
  }

  /** Reads development.get (and the contracts, steward state and FQ projects alongside). */
  async refresh(): Promise<void> {
    const projectId = this.state.projectId ?? processProjectOf(this.list.current.selectedProjectId);
    if (projectId === null) return;
    if (this.state.projectId !== projectId) this.state = { ...IDLE, projectId };
    const generation = ++this.readGeneration;
    const current = () => generation === this.readGeneration && this.state.projectId === projectId;
    if (this.state.data === null) this.patch({ phase: "loading" });
    try {
      const data = await getDevelopmentView(this.bridge, projectId);
      if (!current()) return;
      this.patch({ phase: "ready", data, error: null });
    } catch (error) {
      if (!current()) return;
      this.patch({ phase: "failed", error: isUnavailable(error) ? "The coordinator does not offer the development process yet." : String((error as Error)?.message ?? error) });
      return;
    }
    const [contracts, steward, fq] = await Promise.all([
      getContracts(this.bridge, projectId).catch(() => null),
      stewardState(this.bridge, projectId).catch(() => ({ running: false })),
      this.state.data?.process?.enabled === true ? Promise.resolve(this.state.fqProjects) : listFqProjects(this.bridge).catch(() => []),
    ]);
    if (!current()) return;
    this.patch({ contracts, stewardRunning: steward.running, fqProjects: fq });
  }

  dismissMessage(): void { this.patch({ message: null }); }

  private async run(type: string, body: (commandId: string) => Record<string, unknown>, label: string): Promise<CommandPhase> {
    this.patch({ busy: label, message: null });
    const phase = await runCommand({
      type, body, progressLabel: label,
      call: (t, b) => this.bridge.ksp.call(t, b),
      onPhase: () => {},
      ...(this.options.mintId !== undefined ? { mintId: this.options.mintId } : {}),
    });
    this.patch({ busy: null, ...(phase.phase === "failed" ? { message: failureText(phase.message) } : {}) });
    return phase;
  }

  /** One development.mutate op; the response's process replaces the shown one at once. */
  async mutate(op: DevelopmentOp, label = "Saving…"): Promise<boolean> {
    const projectId = this.state.projectId;
    if (projectId === null) return false;
    const phase = await this.run("development.mutate", (id) => developmentMutateBody(id, projectId, op), label);
    if (phase.phase !== "done") return false;
    const process = phase.body["process"];
    const data = this.state.data;
    if (data !== null && this.state.projectId === projectId && typeof process === "object" && process !== null) {
      this.patch({ data: { ...data, process: process as DevelopmentGet["process"] } });
    }
    void this.refresh(); // artifacts and module files follow the process
    return true;
  }

  async sync(): Promise<void> {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    this.patch({ stewardRunning: true });
    await this.run("development.sync", (id) => syncBody(id, projectId), "Syncing…");
    this.patch({ stewardRunning: false });
    void this.refresh();
  }

  async generateContracts(): Promise<void> {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    this.patch({ generating: true });
    await this.run("development.contract_generate", (id) => syncBody(id, projectId), "Drafting…");
    this.patch({ generating: false });
    void this.refresh();
  }

  /** Signs exactly `text` (the displayed or saved file) for a role. */
  async signContract(role: AgentContractRole, text: string, fromDraft = false): Promise<boolean> {
    const projectId = this.state.projectId;
    if (projectId === null) return false;
    const phase = await this.run("development.contract_sign", (id) => contractSignBody(id, projectId, role, text, fromDraft), "Signing…");
    void this.refresh();
    return phase.phase === "done";
  }

  async revokeContract(role: AgentContractRole): Promise<void> {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    await this.run("development.contract_revoke", (id) => contractRoleBody(id, projectId, role), "Revoking…");
    void this.refresh();
  }

  async discardDraft(role: AgentContractRole): Promise<void> {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    await this.run("development.contract_discard_draft", (id) => contractRoleBody(id, projectId, role), "Discarding…");
    void this.refresh();
  }

  /** Writes project-map.html and returns its graph, or null on failure (the message shows). */
  async buildMap(): Promise<ProjectMapResponse | null> {
    const projectId = this.state.projectId;
    if (projectId === null) return null;
    const phase = await this.run("development.map", (id) => syncBody(id, projectId), "Building map…");
    return phase.phase === "done" ? phase.body as unknown as ProjectMapResponse : null;
  }

  async importFromFocusQueue(fqProjectId: string): Promise<void> {
    const projectId = this.state.projectId;
    if (projectId === null) return;
    await this.run("development.import_fq", (id) => importFqBody(id, fqProjectId, projectId), "Importing…");
    void this.refresh();
  }
}

const registry = new WeakMap<ListModel, DevelopmentModel>();

/** The window's development store for this list (created on first use). */
export function developmentFor(bridge: KairosBridge, list: ListModel): DevelopmentModel {
  let model = registry.get(list);
  if (model === undefined) {
    model = new DevelopmentModel(bridge, list);
    registry.set(list, model);
  }
  return model;
}

export function useDevelopment(model: DevelopmentModel): DevelopmentSnapshot {
  return useSyncExternalStore(
    (notify) => model.subscribe(notify),
    () => model.current,
    () => model.current, // renderToStaticMarkup tests
  );
}
