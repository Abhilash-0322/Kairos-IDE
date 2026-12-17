// The Home screen's data (strategy 4.3 item 2): every in-scope project's
// open tasks with their agents, and every open attention record, "Needs you"
// first. It follows the desktop's subscribe-before-read rule (M16 section
// 3.1, apps/desktop/src/renderer/load.ts): beginLoad subscribes, then the
// snapshot is read, and events that arrive meanwhile are applied after it.
// kairosd already filters lists and events to the device's project scope
// (6.3), so this model never filters by scope itself.
//
// Updates are event-driven re-reads, coalesced per key, never polling. A
// reconnect that resumed its cursor sends no reload_required, so the screen
// keeps its rows and only re-reads what the replayed events name.
import type { AgentView, AttentionRecord, ProjectView, TaskView } from "@kairos/ksp/browser";
import { attentionCounts } from "@kairos/domain/format-status";
import type { KairosBridge, LoadMessage } from "./bridge-types.js";

const OPEN_STATUSES = ["backlog", "in-progress", "qa"];
const PAGE_LIMIT = 100;
const READS_IN_FLIGHT = 6;

export type NeedsYou = { record: AttentionRecord; task: TaskView | null; agent: AgentView | null; project: ProjectView | null };

export type HomeState = {
  phase: "idle" | "loading" | "ready" | "failed";
  projects: ProjectView[];
  /** Open tasks per project, in order_key order. */
  tasks: Map<string, TaskView[]>;
  hostRecords: AttentionRecord[];
  error: string | null;
};

const byOrder = (a: TaskView, b: TaskView): number => a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0;

/** KAI-127: an open record that still calls for the user; a finished turn someone has viewed does not. */
function isOpen(record: AttentionRecord): boolean {
  return attentionCounts(record);
}

/** Open records across tasks, agents, and the host that still call for the user, oldest first, without duplicates. */
export function needsYou(state: HomeState): NeedsYou[] {
  const seen = new Set<string>();
  const out: NeedsYou[] = [];
  const add = (record: AttentionRecord, task: TaskView | null, agent: AgentView | null, project: ProjectView | null) => {
    const id = record["attention_id"];
    if (typeof id !== "string" || seen.has(id) || !isOpen(record)) return;
    seen.add(id);
    out.push({ record, task, agent, project });
  };
  for (const project of state.projects) {
    for (const task of state.tasks.get(project.project_id) ?? []) {
      for (const agent of task.agents ?? []) for (const record of agent.attention ?? []) add(record, task, agent, project);
      for (const record of task.attention ?? []) {
        const agentId = record["agent_id"];
        add(record, task, task.agents?.find((a) => a.agent_id === agentId) ?? null, project);
      }
    }
  }
  for (const record of state.hostRecords) add(record, null, null, null);
  const at = (n: NeedsYou) => String(n.record["raised_at"] ?? "");
  return out.sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
}

export class HomeModel {
  private state: HomeState = { phase: "idle", projects: [], tasks: new Map(), hostRecords: [], error: null };
  private generation = 0;
  private loadId: string | null = null;
  private queued: LoadMessage[] = [];
  private loading = false;
  private disposed = false;
  private readonly rereads = new Map<string, { dirty: boolean; run: () => Promise<void> }>();
  private readonly listeners = new Set<(state: HomeState) => void>();
  private readonly unsubscribe: () => void;
  private readonly bridge: KairosBridge;

  constructor(bridge: KairosBridge) {
    this.bridge = bridge;
    this.unsubscribe = bridge.ksp.onEvent((msg) => this.handle(msg));
  }

  get current(): HomeState { return this.state; }

  subscribe(listener: (state: HomeState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private patch(part: Partial<HomeState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...part };
    for (const listener of this.listeners) listener(this.state);
  }

  findTask(taskId: string): TaskView | null {
    for (const tasks of this.state.tasks.values()) for (const task of tasks) if (task.task_id === taskId) return task;
    return null;
  }

  findAgent(agentId: string): { agent: AgentView; task: TaskView } | null {
    for (const tasks of this.state.tasks.values()) for (const task of tasks) {
      const agent = task.agents?.find((a) => a.agent_id === agentId);
      if (agent !== undefined) return { agent, task };
    }
    return null;
  }

  async load(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.generation;
    this.loading = true;
    this.queued = [];
    this.patch({ phase: "loading", error: null });
    try {
      const { load_id } = await this.bridge.ksp.beginLoad();
      if (generation !== this.generation) return;
      this.loadId = load_id;
      const projects = await this.pages<ProjectView>("project.list", {}, "projects");
      const tasks = new Map<string, TaskView[]>();
      for (const project of projects) tasks.set(project.project_id, await this.projectTasks(project.project_id));
      const hostRecords = await this.pages<AttentionRecord>("attention.list", { scope: "host", open: true }, "records");
      if (generation !== this.generation) return;
      this.loading = false;
      this.patch({ phase: "ready", projects, tasks, hostRecords });
      const held = this.queued; this.queued = [];
      for (const msg of held) this.handle(msg);
    } catch (error) {
      if (generation !== this.generation) return;
      this.loading = false;
      this.patch({ phase: "failed", error: (error as Error).message });
    }
  }

  private async pages<T>(type: string, body: Record<string, unknown>, field: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.bridge.ksp.call(type, { ...body, cursor, limit: PAGE_LIMIT });
      out.push(...(page[field] as T[]));
      cursor = (page["next_cursor"] as string | null) ?? null;
    } while (cursor !== null);
    return out;
  }

  private async projectTasks(projectId: string): Promise<TaskView[]> {
    const rows = await this.pages<TaskView>("task.list", { project_id: projectId, statuses: OPEN_STATUSES }, "tasks");
    const full: TaskView[] = [];
    for (let i = 0; i < rows.length; i += READS_IN_FLIGHT) {
      full.push(...await Promise.all(rows.slice(i, i + READS_IN_FLIGHT).map(async (row) =>
        (await this.bridge.ksp.call("task.get", { task_id: row.task_id }) as { task: TaskView }).task)));
    }
    return full.sort(byOrder);
  }

  private handle(msg: LoadMessage): void {
    if (this.disposed) return;
    if (this.loading) { this.queued.push(msg); return; }
    if (msg.load_id !== this.loadId) return;
    if (msg.kind === "reload_required") { void this.load(); return; }
    const body = msg.event.body;
    const type = typeof body["type"] === "string" ? body["type"] : msg.event.type;
    const payload = (body["payload"] as Record<string, unknown> | undefined) ?? body;
    const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : null;
    if (body["aggregate_type"] === "project" || type === "task.created") { this.coalesce("all", () => this.load()); return; }
    if (type.startsWith("attention.") && payload["scope"] === "host") {
      this.coalesce("host", async () => this.patch({ hostRecords: await this.pages<AttentionRecord>("attention.list", { scope: "host", open: true }, "records") }));
      return;
    }
    if (taskId !== null) this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId));
  }

  private coalesce(key: string, run: () => Promise<void>): void {
    const entry = this.rereads.get(key);
    if (entry !== undefined) { entry.dirty = true; entry.run = run; return; }
    const fresh = { dirty: false, run };
    this.rereads.set(key, fresh);
    const generation = this.generation;
    void (async () => {
      try {
        do { fresh.dirty = false; await fresh.run(); } while (fresh.dirty && generation === this.generation && !this.disposed);
      } catch (error) {
        if (generation === this.generation) this.patch({ error: (error as Error).message });
      } finally { this.rereads.delete(key); }
    })();
  }

  private async rereadTask(taskId: string): Promise<void> {
    const { task } = await this.bridge.ksp.call("task.get", { task_id: taskId }) as { task: TaskView };
    const tasks = new Map(this.state.tasks);
    const list = (tasks.get(task.project_id) ?? []).filter((row) => row.task_id !== taskId);
    if (OPEN_STATUSES.includes(task.status)) list.push(task);
    tasks.set(task.project_id, list.sort(byOrder));
    this.patch({ tasks });
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.unsubscribe();
    this.listeners.clear();
  }
}
