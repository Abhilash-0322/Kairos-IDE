import type { AgentView, TaskView } from "@kairos/ksp/ksp";
import { eventMeaning, type ListModel } from "./load.js";

export type AgentState = { vm: { agent: AgentView; task: TaskView } | null; stale: boolean; error: string | null };

/** Header reads consume the same subscription boundary and budget as the list. */
export class AgentModel {
  private state: AgentState = { vm: null, stale: true, error: null };
  private readonly listeners = new Set<() => void>();
  private readonly off: (() => void)[] = [];
  private generation = -1;
  private loadId: string | null = null;
  private version = 0;
  private readGeneration = -1;
  private pending = false;
  private dirty = false;
  private disposed = false;
  private readonly loads: ListModel;
  private readonly agentId: string;
  constructor(loads: ListModel, agentId: string) {
    this.loads = loads; this.agentId = agentId;
  }
  get current(): AgentState { return this.state; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private patch(part: Partial<AgentState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...part };
    for (const listener of this.listeners) listener();
  }
  start(): void {
    if (this.off.length || this.disposed) return;
    this.off.push(this.loads.onEvent((msg) => {
      const { body, payload } = eventMeaning(msg);
      if (msg.load_id !== this.loadId) return;
      if (payload["agent_id"] === this.agentId || body["aggregate_id"] === this.agentId ||
          (this.state.vm !== null && payload["task_id"] === this.state.vm.task.task_id)) void this.refresh();
    }));
    this.off.push(this.loads.subscribe((state) => {
      const changed = state.generation !== this.generation || state.loadId !== this.loadId;
      this.generation = state.generation; this.loadId = state.loadId;
      if (changed) {
        this.version += 1;
        this.patch({ stale: true });
        if (state.loadId !== null) void this.refresh();
      } else if (state.stale) this.patch({ stale: true });
      else if (this.readGeneration === state.generation && this.state.error === null) this.patch({ stale: false });
    }));
  }
  async refresh(): Promise<void> {
    if (this.disposed || this.loads.current.loadId === null) return;
    if (this.pending) { this.dirty = true; return; }
    this.pending = true; this.dirty = false;
    const generation = this.loads.current.generation;
    const version = this.version;
    try {
      const { agent } = await this.loads.read("agent.get", { agent_id: this.agentId }, generation) as unknown as { agent: AgentView };
      if (this.disposed || version !== this.version || !this.loads.isCurrent(generation)) return;
      if (agent.agent_id !== this.agentId) throw new Error("Agent response identity differs from the selected agent");
      const { task } = await this.loads.read("task.get", { task_id: agent.task_id }, generation) as unknown as { task: TaskView };
      if (task.task_id !== agent.task_id) throw new Error("Task response identity differs from the agent's task");
      if (!this.disposed && version === this.version && this.loads.isCurrent(generation)) {
        const observed = agent.status_runtime;
        const current = agent.runtime;
        const oldRuntime = observed != null && (current === null || observed.session_id !== current.session_id || observed.runtime_epoch !== current.runtime_epoch);
        const view = oldRuntime && agent.status != null ? { ...agent, status: { ...agent.status, stale: true } } : agent;
        this.readGeneration = generation;
        this.patch({ vm: { agent: view, task }, stale: this.loads.current.stale, error: null });
      }
    } catch (error) {
      if (!this.disposed && version === this.version && this.loads.isCurrent(generation)) this.patch({ stale: true, error: (error as Error).message });
    } finally {
      this.pending = false;
      if (this.dirty && !this.disposed) void this.refresh();
    }
  }
  dispose(): void {
    this.disposed = true; this.version += 1;
    for (const off of this.off.splice(0)) off();
    this.listeners.clear();
  }
}
