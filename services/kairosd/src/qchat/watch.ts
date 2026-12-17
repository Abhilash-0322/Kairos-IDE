// KAI-154: the QChat orchestrator's watch. While `qchat.orchestrator.watch` is on, it follows committed
// `attention.raised` events the way M20's dispatcher does (notifications/dispatcher.ts): the event
// table is authoritative, so nothing here polls agent state. A record the orchestrator handles
// (watchReason: a question, a turn that ended, a provider error such as a usage limit, a self-reported
// block, a failure, an attention request) waits QCHAT_WATCH.debounceMs per agent; then, once the
// orchestrator conversation is idle and under its hourly turn budget, the agents whose records are
// still open go to one watch turn with their state, history, and terminal screen.
//
// Permission prompts (ECX-030) come from the live agents' screens instead, read every approvalScanMs:
// a provider version without hooks raises no record for one. A prompt open for approvalDebounceMs
// joins the next turn, once: one the orchestrator left for the user is not asked about again, and
// its card closes when the prompt does. Repeated prompts are normal work, so no loop guard counts them.
//
// KAI-227: each watch turn holds one project's agents and runs in that project's Orchestrator, so
// projects do not wait for each other. The switch and the hourly turn budget stay shared.
//
// Guards: a record raised while kairosd was down for long is skipped (staleMs); an agent the user
// already answered drops out (its record resolved); a closed task, an archived one, or a resolved
// agent is not watched; a turn end that is already ready for review (its task in QA, or its plan's
// checklist done: watchSettled) gets a Needs-you card with no turn; and an agent the orchestrator keeps nudging (maxInterventions in the window,
// or maxQuickRestops quick re-stops in a row) escalates to the user instead of looping. Escalations
// tied to a record resolve when it does.
import type { AgentView } from "@kairos/domain";
import { QCHAT_PROVIDER_LABELS, QCHAT_WATCH, QCHAT_WATCH_REASON_LABELS, watchReason, watchScreen, watchSettled, watchSettledText, type QChatEscalationReason, type QChatProvider, type QChatWatchItem, type QChatWatchSettled } from "@kairos/domain/qchat";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalPrompt, ApprovalScan } from "../approvals/service.js";
import type { IdentityStore, ProjectView, StorageReader } from "../identity/index.js";
import type { QChatWatchState } from "./store.js";

type RaisedRecord = {
  attention_id: string; scope: string; agent_id: string | null; task_id: string | null;
  kind: string; reason: string | null; summary: string; channel?: string; raised_at: string;
};
type EventPage = { events: { seq: number; occurred_at: number; payload_json: string }[] };

/** An escalation Kairos raises itself (no turn): the agent keeps stopping. */
export interface DirectEscalation { project_id: string; task_key: string | null; agent_id: string | null; attention_id: string | null; reason: QChatEscalationReason; text: string }

export interface WatcherOptions {
  storage: StorageReader;
  identity: IdentityStore;
  support: string;
  /** Settings' qchat.orchestrator.watch, read on every tick. */
  enabled(): boolean;
  /** The service's state object; the watcher changes it and calls save(). */
  state: QChatWatchState;
  save(): void;
  /** Whether a watch turn may start now for a project: its Orchestrator's conversation runs nothing. */
  idle(projectId: string): boolean;
  /** Starts one watch turn in the project's Orchestrator; false when it could not (the items return to pending). */
  start(projectId: string, items: QChatWatchItem[]): boolean;
  escalate(entries: DirectEscalation[]): void;
  /** The last rows of the agent's terminal, or null. */
  screen(agent: AgentView): Promise<string | null>;
  /** The permission prompts open on live agents' screens; null while they cannot be read. */
  approvals(): Promise<Pick<ApprovalScan, "prompts" | "unreadable"> | null>;
  /** The watch's shown state changed (pending, paused, watching, escalations). */
  changed(): void;
  now(): number;
  trace(event: string, data: Record<string, unknown>): void;
  pollMs?: number;
}

const PAGE = 100;
const POLL_MS = 2_000;
const RESOLVE_CHECK_MS = 15_000;
const COUNT_MS = 60_000;
const OPEN = new Set(["backlog", "in-progress", "qa"]);
const HOUR_MS = 3_600_000;

const providerLabel = (provider: string): string => QCHAT_PROVIDER_LABELS[provider as QChatProvider] ?? provider;
export const agentLabel = (agent: { title: string | null; provider: string }): string =>
  (agent.title ? `${providerLabel(agent.provider)} agent "${agent.title.slice(0, 40)}"` : `${providerLabel(agent.provider)} agent`);

/** A settled stop's card: ready for review, raised by Kairos with no turn and no intervention counted. */
const settledEscalation = (item: QChatWatchItem, settled: QChatWatchSettled): DirectEscalation => ({
  project_id: item.project_id, task_key: item.task_key, agent_id: item.agent_id, attention_id: item.attention_id, reason: "approval", text: watchSettledText(item, settled),
});

export class QChatWatcher {
  readonly #o: WatcherOptions;
  /** Per agent, its newest unhandled record and when the watch saw it. */
  readonly pending = new Map<string, { record: RaisedRecord; seen: number }>();
  /** Per agent, its open permission prompt, when the watch saw it, and whether a turn already had it. */
  readonly prompts = new Map<string, { prompt: ApprovalPrompt; seen: number; handled: boolean }>();
  #lastScan = 0;
  /** Open tasks with live agents and those agents, counted once a minute while watching. */
  watching: { tasks: number; agents: number; projects: ReadonlyMap<string, number> } | null = null;
  /** KAI-227: the project of each waiting agent; an agent keeps its task, and a task its project. */
  #projects = new Map<string, string>();
  /** Why due agents wait: the hourly budget is spent. */
  paused: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #lastResolve = 0;
  #lastCount = 0;
  #stopped = false;
  /** Due turn-end records #settle already found not settled, so a busy pass does not read them again. */
  readonly #unsettled = new Set<string>();

  constructor(options: WatcherOptions) {
    this.#o = options;
  }

  start(): void {
    this.#stopped = false;
    this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #arm(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => { void this.tick().finally(() => this.#arm()); }, this.#o.pollMs ?? POLL_MS);
    this.#timer.unref?.();
  }

  /** One pass: read new raises, resolve escalations, start a due turn, count what is watched. Serialized. */
  tick(): Promise<void> {
    if (this.#running !== null) return this.#running;
    const run = this.#tick().catch((error: unknown) => this.#o.trace("qchat.watch_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }));
    this.#running = run.finally(() => { this.#running = null; });
    return this.#running;
  }

  async #tick(): Promise<void> {
    const o = this.#o;
    if (!o.enabled()) {
      // Off: forget the backlog, so turning watch on starts from that moment.
      const had = o.state.cursor !== null || this.pending.size > 0 || this.prompts.size > 0 || this.watching !== null;
      if (o.state.cursor !== null) { o.state.cursor = null; o.save(); }
      this.pending.clear();
      this.prompts.clear();
      this.watching = null;
      this.paused = null;
      if (had) o.changed();
      await this.#resolveEscalations();
      return;
    }
    await this.#drain();
    await this.#scanPrompts();
    await this.#resolveEscalations();
    await this.#dispatch();
    if (o.now() - this.#lastCount >= COUNT_MS || this.watching === null) await this.#count();
  }

  async #drain(): Promise<void> {
    const o = this.#o;
    if (o.state.cursor === null) {
      const bounds = await o.storage.query<{ floor: number; head: number }>("events.bounds");
      o.state.cursor = bounds.head;
      o.save();
      o.trace("qchat.watch_started", { cursor: bounds.head });
      return;
    }
    const before = o.state.cursor;
    let added = false;
    for (;;) {
      const page: EventPage = await o.storage.query<EventPage>("events.after", { after: o.state.cursor, limit: PAGE, pendingLimit: 1, types: ["attention.raised"] });
      for (const event of page.events) {
        o.state.cursor = event.seq;
        if (o.now() - event.occurred_at > QCHAT_WATCH.staleMs) continue;
        let record: RaisedRecord;
        try { record = JSON.parse(event.payload_json) as RaisedRecord; } catch { continue; }
        if (this.consider(record)) added = true;
      }
      if (page.events.length < PAGE) break;
    }
    if (o.state.cursor !== before) o.save();
    if (added) { await this.#locate(); o.changed(); }
  }

  /** KAI-227: an agent's project, remembered while it waits; null when the agent or its task is gone. */
  async #projectOf(agentId: string): Promise<string | null> {
    const known = this.#projects.get(agentId);
    if (known !== undefined) return known;
    const agent = await this.#o.identity.agent(agentId);
    const task = agent === null ? null : await this.#o.identity.task(agent.task_id);
    if (task === null) return null;
    this.#projects.set(agentId, task.project_id);
    return task.project_id;
  }

  /** Looks up the waiting agents' projects, for the per-project counts, and forgets agents that no longer wait. */
  async #locate(): Promise<void> {
    for (const agent of this.#projects.keys()) if (!this.pending.has(agent) && !this.prompts.has(agent)) this.#projects.delete(agent);
    for (const agent of [...this.pending.keys(), ...this.prompts.keys()]) {
      try { await this.#projectOf(agent); } catch { /* The next pass asks again; until then only All counts it. */ }
    }
  }

  /** Queues one raised record when the orchestrator handles its kind. The agent's newest record wins. */
  consider(record: RaisedRecord): boolean {
    if (record.scope !== "agent" || typeof record.agent_id !== "string" || typeof record.attention_id !== "string") return false;
    if (watchReason(record) === null) return false;
    this.pending.set(record.agent_id, { record, seen: this.#o.now() });
    return true;
  }

  /** Reads the open permission prompts; a prompt that closed drops out, with the card it raised. */
  async #scanPrompts(): Promise<void> {
    const o = this.#o;
    if (o.now() - this.#lastScan < QCHAT_WATCH.approvalScanMs) return;
    this.#lastScan = o.now();
    let scan: Awaited<ReturnType<WatcherOptions["approvals"]>>;
    try { scan = await o.approvals(); } catch (error) {
      o.trace("qchat.watch_prompts_failed", { message: String((error as Error)?.message ?? error).slice(0, 200) });
      return;
    }
    if (scan === null) return;
    const open = new Map(scan.prompts.map((p) => [p.agent_id, p]));
    const unread = new Set(scan.unreadable.map((u) => u.agent_id));
    const closed = new Set<string>();
    let changed = false;
    for (const [agent, entry] of this.prompts) {
      if (unread.has(agent) || open.get(agent)?.dialog_id === entry.prompt.dialog_id) continue;
      this.prompts.delete(agent);
      changed = true;
      if (entry.handled) closed.add(agent);
    }
    for (const [agent, prompt] of open) {
      if (this.prompts.has(agent)) continue;
      this.prompts.set(agent, { prompt, seen: o.now(), handled: false });
      changed = true;
    }
    const keep = o.state.escalations.filter((e) => !((e.reason === "approval" || e.reason === "failure") && e.attention_id === null && e.agent_id !== null && closed.has(e.agent_id)));
    if (keep.length < o.state.escalations.length) { o.state.escalations = keep; o.save(); }
    if (changed) { await this.#locate(); o.changed(); }
  }

  /** The watch item for an open permission prompt of a watched agent, or null. */
  async #promptItem(prompt: ApprovalPrompt, seen: number, projects: Map<string, ProjectView>): Promise<QChatWatchItem | null> {
    const found = await this.#agentItem(prompt.agent_id, projects);
    return found === null ? null : {
      ...found.base, attention_id: null, reason: "approval", kind: "permission prompt", raised_at: new Date(seen).toISOString(),
      summary: prompt.detail.replace(/\s+/g, " "), interventions: 0,
      screen: watchScreen([prompt.detail, ...prompt.options.map((option, i) => `${i + 1}. ${option}`)].join("\n"), "approval"),
      approval: { dialog_id: prompt.dialog_id, risk: prompt.risk, truncated: prompt.truncated },
    };
  }

  /** Agents waiting for the next turn, in one project or all (null): stopped ones, and those with a prompt no turn has had. */
  waiting(projectId: string | null): number {
    const agents = new Set([...this.pending.keys(), ...[...this.prompts].filter(([, p]) => !p.handled).map(([agent]) => agent)]);
    return projectId === null ? agents.size : [...agents].filter((agent) => this.#projects.get(agent) === projectId).length;
  }

  /** Open tasks with live agents, in one project or all (null); null while nothing is counted. */
  watchingTasks(projectId: string | null): number | null {
    if (this.watching === null) return null;
    return projectId === null ? this.watching.tasks : this.watching.projects.get(projectId) ?? 0;
  }

  /** The entries whose project's Orchestrator is free, each with its project; one whose agent is gone is dropped. */
  async #ready<T>(entries: readonly T[], agentOf: (entry: T) => string, gone: (agentId: string) => void): Promise<{ entry: T; project: string }[]> {
    const out: { entry: T; project: string }[] = [];
    for (const entry of entries) {
      const agentId = agentOf(entry);
      let project: string | null;
      try { project = await this.#projectOf(agentId); } catch { continue; }
      if (project === null) gone(agentId);
      else if (this.#o.idle(project)) out.push({ entry, project });
    }
    return out;
  }

  async #dispatch(): Promise<void> {
    const o = this.#o;
    const now = o.now();
    const asking = [...this.prompts.values()].filter((p) => !p.handled && now - p.seen >= QCHAT_WATCH.approvalDebounceMs).sort((a, b) => a.seen - b.seen);
    const due = [...this.pending.values()].filter((p) => now - p.seen >= QCHAT_WATCH.debounceMs).sort((a, b) => a.seen - b.seen);
    if (due.length === 0 && asking.length === 0) { this.#setPaused(null); return; }
    if (await this.#settle(due) && asking.length === 0) return;
    // KAI-227: only agents whose project's Orchestrator is free; the others wait for theirs.
    const askingReady = await this.#ready(asking, (p) => p.prompt.agent_id, () => {});
    const dueReady = await this.#ready(due.filter((p) => this.pending.get(p.record.agent_id!) === p), (p) => p.record.agent_id!, (agent) => { this.pending.delete(agent); });
    if (askingReady.length === 0 && dueReady.length === 0) return;
    o.state.turns = o.state.turns.filter((t) => now - t < HOUR_MS);
    if (o.state.turns.length >= QCHAT_WATCH.maxTurnsPerHour) {
      this.#setPaused(`${QCHAT_WATCH.maxTurnsPerHour} watch turns ran in the last hour; the next starts at ${new Date(o.state.turns[0]! + HOUR_MS).toISOString()}`);
      return;
    }
    this.#setPaused(null);
    // One turn per project, at most as many as the hour's budget has left; the rest stay waiting.
    type Batch = { items: QChatWatchItem[]; taken: Map<string, { entry: { record: RaisedRecord; seen: number }; history: { at: number[]; quick: number } }>; asked: { handled: boolean }[] };
    const batches = new Map<string, Batch>();
    const turnsLeft = QCHAT_WATCH.maxTurnsPerHour - o.state.turns.length;
    const room = (project: string): boolean => {
      const batch = batches.get(project);
      return batch === undefined ? batches.size < turnsLeft : batch.items.length < QCHAT_WATCH.batchAgents;
    };
    const batchOf = (project: string): Batch => {
      let batch = batches.get(project);
      if (batch === undefined) { batch = { items: [], taken: new Map(), asked: [] }; batches.set(project, batch); }
      return batch;
    };
    const direct: DirectEscalation[] = [];
    const projects = new Map<string, ProjectView>();
    // Prompts first: each one blocks an agent mid-turn, and answering it is quick.
    for (const { entry, project } of askingReady) {
      if (!room(project)) continue;
      let item: QChatWatchItem | null;
      try { item = await this.#promptItem(entry.prompt, entry.seen, projects); } catch (error) {
        o.trace("qchat.watch_item_failed", { agent_id: entry.prompt.agent_id, message: String((error as Error)?.message ?? error).slice(0, 200) });
        continue;
      }
      if (item === null) continue;
      const batch = batchOf(project);
      batch.items.push(item);
      batch.asked.push(entry);
    }
    for (const { entry: p, project } of dueReady) {
      if (!room(project)) continue;
      this.pending.delete(p.record.agent_id!);
      let found: { item: QChatWatchItem; settled: QChatWatchSettled | null } | null;
      try { found = await this.#item(p.record, projects); } catch (error) {
        o.trace("qchat.watch_item_failed", { attention_id: p.record.attention_id, message: String((error as Error)?.message ?? error).slice(0, 200) });
        continue;
      }
      if (found === null) continue;
      const { item, settled } = found;
      if (settled !== null) {
        // The task moved to QA while the stop waited: the card says so, with no turn.
        direct.push(settledEscalation(item, settled));
        o.trace("qchat.watch_settled", { attention_id: item.attention_id, settled });
        continue;
      }
      const history = o.state.interventions[item.agent_id] ?? { at: [], quick: 0 };
      history.at = history.at.filter((t) => now - t < QCHAT_WATCH.interventionWindowMs);
      const last = history.at.at(-1);
      const raised = Date.parse(item.raised_at);
      const quick = last !== undefined && Number.isFinite(raised) && raised - last < QCHAT_WATCH.quickRestopMs ? history.quick + 1 : 0;
      if (quick >= QCHAT_WATCH.maxQuickRestops || history.at.length >= QCHAT_WATCH.maxInterventions) {
        const why = quick >= QCHAT_WATCH.maxQuickRestops
          ? `stopped again within ${QCHAT_WATCH.quickRestopMs / 60_000} minutes of each of the orchestrator's last ${QCHAT_WATCH.maxQuickRestops} interventions`
          : `stopped again after ${history.at.length} orchestrator interventions in ${QCHAT_WATCH.interventionWindowMs / HOUR_MS} hours`;
        direct.push({
          project_id: item.project_id, task_key: item.task_key, agent_id: item.agent_id, attention_id: item.attention_id, reason: "failure",
          text: `${agentLabel({ title: item.agent_title, provider: item.provider })} ${QCHAT_WATCH_REASON_LABELS[item.reason]} and ${why}; the orchestrator stopped nudging it.`,
        });
        delete o.state.interventions[item.agent_id];
        continue;
      }
      item.interventions = history.at.length;
      const batch = batchOf(project);
      batch.items.push(item);
      batch.taken.set(item.agent_id, { entry: p, history: { at: [...history.at, now], quick } });
    }
    if (direct.length > 0) o.escalate(direct);
    for (const [project, { items, taken, asked }] of batches) {
      if (o.start(project, items)) {
        for (const [agent, { history }] of taken) o.state.interventions[agent] = history;
        for (const entry of asked) entry.handled = true;
        o.state.turns.push(now);
        o.trace("qchat.watch_turn", { agents: items.length });
      } else {
        // The orchestrator became busy: the agents wait for the next pass, unless a newer record replaced them.
        for (const [agent, { entry }] of taken) if (!this.pending.has(agent)) this.pending.set(agent, entry);
      }
    }
    // Forget agents with no intervention left in the window.
    for (const [agent, history] of Object.entries(o.state.interventions)) {
      if (history.at.every((t) => now - t >= QCHAT_WATCH.interventionWindowMs)) delete o.state.interventions[agent];
    }
    o.save();
    o.changed();
  }

  /**
   * Settled stops (watchSettled) raise their Needs-you card at once, even while a turn runs or the
   * hourly budget is spent; the others stay due. Returns whether nothing is left due.
   */
  async #settle(due: { record: RaisedRecord; seen: number }[]): Promise<boolean> {
    const o = this.#o;
    const direct: DirectEscalation[] = [];
    let left = 0;
    for (const p of due) {
      if (watchReason(p.record) !== "turn_ended" || this.#unsettled.has(p.record.attention_id)) { left += 1; continue; }
      let found: { item: QChatWatchItem; settled: QChatWatchSettled | null } | null;
      try { found = await this.#item(p.record, new Map()); } catch { left += 1; continue; }
      if (found === null) { this.pending.delete(p.record.agent_id!); continue; }
      if (found.settled === null) { this.#unsettled.add(p.record.attention_id); left += 1; continue; }
      this.pending.delete(p.record.agent_id!);
      direct.push(settledEscalation(found.item, found.settled));
      o.trace("qchat.watch_settled", { attention_id: p.record.attention_id, settled: found.settled });
    }
    // Remember only records still waiting.
    const waiting = new Set([...this.pending.values()].map((p) => p.record.attention_id));
    for (const id of this.#unsettled) if (!waiting.has(id)) this.#unsettled.delete(id);
    if (direct.length > 0) { o.escalate(direct); o.save(); o.changed(); }
    if (left === 0) this.#setPaused(null);
    return left === 0;
  }

  #setPaused(paused: string | null): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.#o.changed();
  }

  /** The watch item for a still-open record of a watched agent, and whether it is settled without a turn; or null. */
  async #item(record: RaisedRecord, projects: Map<string, ProjectView>): Promise<{ item: QChatWatchItem; settled: QChatWatchSettled | null } | null> {
    const o = this.#o;
    const current = await o.storage.query<{ resolved_at: string | null } | null>("attention.get", { attention_id: record.attention_id });
    if (current === null || current.resolved_at !== null) return null;
    const found = await this.#agentItem(record.agent_id!, projects);
    if (found === null) return null;
    const { agent, task, base } = found;
    const reason = watchReason(record)!;
    // The plan is read only for a turn end outside QA, the one case it decides.
    const plan = reason === "turn_ended" && task.status !== "qa" ? await readFile(join(base.task_dir, "plan.md"), "utf8").catch(() => null) : null;
    const settled = watchSettled({ reason, task_status: task.status }, plan);
    let screen: string | null = null;
    if (settled === null && agent.runtime !== null) {
      try { screen = watchScreen(await o.screen(agent), reason); } catch { screen = null; }
    }
    const item: QChatWatchItem = {
      ...base, attention_id: record.attention_id, reason, kind: record.kind, summary: record.summary ?? "", raised_at: record.raised_at,
      interventions: 0, screen,
    };
    return { item, settled };
  }

  /** What every watch item says about its agent and task; null when the agent is not watched (resolved, or its task closed or archived). */
  async #agentItem(agentId: string, projects: Map<string, ProjectView>) {
    const o = this.#o;
    const agent = await o.identity.agent(agentId);
    if (agent === null || agent.resolution !== null) return null;
    const task = await o.identity.task(agent.task_id);
    if (task === null || !OPEN.has(task.status) || (task as { archived?: boolean }).archived === true) return null;
    if (projects.size === 0) for (const p of await o.identity.projectsAfter(null, 500)) projects.set(p.project_id, p);
    const base = {
      agent_id: agent.agent_id, agent_title: agent.title, provider: agent.provider, model: agent.model, stage: agent.stage, activity: agent.activity,
      session_id: agent.runtime?.session_id ?? null,
      task_key: task.key, task_id: task.task_id, task_title: task.title, task_status: task.status, project_id: task.project_id,
      project_name: projects.get(task.project_id)?.name ?? task.project_id,
      task_dir: join(o.support, "tasks", task.key),
      others: task.agents.filter((a) => a.agent_id !== agent.agent_id && a.resolution === null)
        .map((a) => ({ agent_id: a.agent_id, provider: a.provider, stage: a.stage, title: a.title, live: a.runtime !== null })),
    };
    return { agent, task, base };
  }

  /** Escalations a watch record started resolve with that record: the agent moved on. */
  async #resolveEscalations(): Promise<void> {
    const o = this.#o;
    if (o.now() - this.#lastResolve < RESOLVE_CHECK_MS) return;
    this.#lastResolve = o.now();
    const keep = [];
    let dropped = false;
    for (const e of o.state.escalations) {
      if (e.attention_id !== null) {
        const record = await o.storage.query<{ resolved_at: string | null } | null>("attention.get", { attention_id: e.attention_id }).catch(() => undefined);
        if (record === null || (record !== undefined && record.resolved_at !== null)) { dropped = true; continue; }
      }
      keep.push(e);
    }
    if (!dropped) return;
    o.state.escalations = keep;
    o.save();
    o.changed();
  }

  /** How many open tasks have live agents, and how many agents: the panel's "Watching" line. */
  async #count(): Promise<void> {
    const o = this.#o;
    this.#lastCount = o.now();
    let tasks = 0;
    let agents = 0;
    const projects = new Map<string, number>();
    let after: string | null = null;
    for (;;) {
      const page = await o.identity.tasksAfter(null, after, 500);
      for (const task of page) {
        if (!OPEN.has(task.status) || (task as { archived?: boolean }).archived === true) continue;
        const full = await o.identity.task(task.task_id);
        const live = (full?.agents ?? []).filter((a) => a.resolution === null && a.runtime !== null).length;
        if (live > 0) { tasks += 1; agents += live; projects.set(task.project_id, (projects.get(task.project_id) ?? 0) + 1); }
      }
      if (page.length < 500) break;
      after = page.at(-1)!.task_id;
    }
    const was = this.watching;
    const changed = was?.tasks !== tasks || was.agents !== agents || [...projects].some(([id, n]) => was.projects.get(id) !== n);
    this.watching = { tasks, agents, projects };
    if (changed) o.changed();
  }
}
