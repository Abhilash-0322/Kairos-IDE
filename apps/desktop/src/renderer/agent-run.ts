// KAI-220: one agent's Pause and Play, shared by the agent row (its button, right-click menu and ⋯
// menu), its Supervise pane (its button and menu) and the agent pane. Pause is session.pause: the agent is interrupted, quits and closes, about
// 10 s. Play is session.resume, which returns to the same conversation. One command runs per agent at
// a time, and every surface showing the agent reads the same progress and failure.
// KAI-233: Restart is session.create for an agent whose launch failed before its process ran. kairosd adds
// the options and the first prompt it recorded for that launch, so the app sends neither.
import { useSyncExternalStore } from "react";
import type { AgentView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "./bridge.js";
import { runCommand, type CommandPhase } from "./commands.js";
import { hostTagOf } from "./peer-host.js";
import { pausedCause, sessionRuns } from "./session-end-cause.js";

/** KAI-233: `restart` starts an agent that never ran, with the launch it was meant to have. */
export type RunAction = "pause" | "play" | "restart";
type RuntimeKey = { session_id: string; runtime_epoch: number };

const keyOf = (runtime: RuntimeKey): string => `${runtime.session_id}/${runtime.runtime_epoch}`;

/** The session an ended agent resumes: kairosd clears `runtime` when a session ends, so its status names it. */
export function resumableRuntime(agent: AgentView): RuntimeKey | null {
  const last = agent.runtime ?? agent.status_runtime ?? null;
  return last === null ? null : { session_id: last.session_id, runtime_epoch: last.runtime_epoch };
}

/**
 * Whether the agent's first launch failed before any process ran: `failed`, with no exit and no later
 * generation. Only this is a failure to start; a process that died carries `ended`.
 */
export function neverStarted(agent: AgentView): boolean {
  const status = agent.status ?? null;
  return agent.runtime === null && status !== null && status.state === "failed" && status.ended === null && agent.status_runtime?.runtime_epoch === 1;
}

/**
 * What this client may send. session.pause is local only (`remote_access: null`), so a paired phone or
 * the remote web client never offers Pause; session.resume and session.create need Operate there. The demo bridge may do
 * neither. Duck-typed like mobile/device-access.ts, which would pull the phone's demo data in here.
 */
export function mayRun(bridge: KairosBridge, action: RunAction): boolean {
  const b = bridge as { demo?: unknown; control?: { onState?: unknown; state?: { whoami?: { access?: unknown } }; lastWhoami?: { access?: unknown } | null } };
  if (b.demo === true) return false;
  if (typeof b.control?.onState !== "function") return true;
  return action !== "pause" && (b.control.state?.whoami ?? b.control.lastWhoami)?.access === "operate";
}

/**
 * The action an agent offers: Pause while its session is live, Play once it ended, however it ended
 * (paused, asleep, terminated or failed: kairosd resumes all of them), when its conversation is recorded.
 * Restart when its launch never ran, whatever its provider. Never for a command (`generic`) otherwise, a
 * resolved agent, or an agent on another Mac. An agent the user paused
 * keeps its Play without a conversation, so the control can say why it cannot run (`runBlocked`).
 */
export function runAction(agent: AgentView, bridge: KairosBridge): RunAction | null {
  if ((agent.resolution ?? null) !== null || hostTagOf(agent) !== null) return null;
  if (neverStarted(agent)) return mayRun(bridge, "restart") ? "restart" : null;
  if (agent.provider === "generic") return null;
  if (sessionRuns(agent)) return mayRun(bridge, "pause") ? "pause" : null;
  if (resumableRuntime(agent) === null || (agent.provider_session_id === null && pausedCause(agent) === null)) return null;
  return mayRun(bridge, "play") ? "play" : null;
}

/** Why the offered action cannot run now, or null: both need the conversation Play returns to. */
export function runBlocked(agent: AgentView, action: RunAction): string | null {
  if (action === "restart" || agent.provider_session_id !== null) return null;
  return action === "pause" ? "Kairos has not recorded this agent's conversation yet, so Play could not bring it back. Pause works once it has."
    : "Kairos has no recorded conversation for this agent, so it cannot continue it.";
}

/** An agent's running command, its last failure, or its last success (`done`). `session` is the generation it was sent for. */
export type RunState = { action: RunAction; session: string; phase: Extract<CommandPhase, { phase: "running" | "review" | "failed" }> | { phase: "done" } };

/** After a command succeeded and until the agent's own view shows it: the button has already switched. */
function ahead(agent: AgentView, state: RunState | null): RunAction | null {
  if (state?.phase.phase !== "done") return null;
  const now = resumableRuntime(agent);
  return now !== null && keyOf(now) === state.session && sessionRuns(agent) === (state.action === "pause") ? state.action : null;
}

type Store = { runs: Map<string, RunState>; listeners: Set<() => void> };
const stores = new WeakMap<KairosBridge, Store>();
function storeOf(bridge: KairosBridge): Store {
  let store = stores.get(bridge);
  if (store === undefined) stores.set(bridge, store = { runs: new Map(), listeners: new Set() });
  return store;
}
function put(bridge: KairosBridge, agentId: string, state: RunState | null): void {
  const store = storeOf(bridge);
  if (state === null) store.runs.delete(agentId);
  else store.runs.set(agentId, state);
  for (const listener of store.listeners) listener();
}

export const runStateOf = (bridge: KairosBridge, agentId: string): RunState | null => storeOf(bridge).runs.get(agentId) ?? null;

export function useRunState(bridge: KairosBridge, agentId: string): RunState | null {
  const read = () => runStateOf(bridge, agentId);
  return useSyncExternalStore(
    (notify) => { const { listeners } = storeOf(bridge); listeners.add(notify); return () => { listeners.delete(notify); }; },
    read, read,
  );
}

/** The failure in words; kairosd's own message otherwise. */
function failureText(action: RunAction, message: string): string {
  if (action === "pause" && message.startsWith("E_UNKNOWN_TYPE")) return "The running Kairos service is older than this app and cannot pause agents yet.";
  return `${action === "pause" ? "Not paused" : action === "restart" ? "Not restarted" : "Not resumed"}. ${message}`;
}

const COMMAND = {
  pause: { type: "session.pause", progress: "Pausing…", title: "Pausing this agent. It can take about 10 seconds." },
  play: { type: "session.resume", progress: "Resuming…", title: "Resuming this agent's conversation" },
  restart: { type: "session.create", progress: "Restarting…", title: "Starting this agent again" },
} as const;

/** The button's word for an action. */
export const RUN_WORD: Record<RunAction, string> = { pause: "Pause", play: "Play", restart: "Restart" };

/** Sends the agent's Pause, Play or Restart. Does nothing while one is already running for it. */
export async function runAgent(bridge: KairosBridge, agent: AgentView, action: RunAction, onDone?: () => void): Promise<void> {
  const busy = runStateOf(bridge, agent.agent_id)?.phase.phase;
  const runtime = resumableRuntime(agent);
  if (busy === "running" || busy === "review" || runtime === null) return;
  const session = keyOf(runtime);
  const set = (phase: RunState["phase"]) => put(bridge, agent.agent_id, { action, session, phase });
  try {
    await runCommand({
      type: COMMAND[action].type,
      progressLabel: COMMAND[action].progress,
      call: (type, body) => bridge.ksp.call(type, body),
      // The terminal takes its pane's size once it opens; 80x24 is the size before that.
      body: (commandId) => action === "restart"
        ? { command_id: commandId, task_id: agent.task_id, agent_id: agent.agent_id, provider: agent.provider, provider_options: {}, cols: 80, rows: 24 }
        : { command_id: commandId, session_id: runtime.session_id },
      onPhase: (phase) => {
        if (phase.phase === "done") { set({ phase: "done" }); onDone?.(); }
        else set(phase.phase === "failed" ? { phase: "failed", message: failureText(action, phase.message) } : phase);
      },
    });
  } catch (error) {
    set({ phase: "failed", message: failureText(action, (error as Error).message) });
  }
}

export type RunControl = {
  action: RunAction;
  /** The menu item and the pane's button: "Pause agent", "Pausing…". */
  label: string;
  title: string;
  busy: boolean;
  /** The reason it cannot run, shown instead of running it, or null. */
  blocked: string | null;
  /** The agent's state in words while its own status lags behind the command, or null. */
  note: string | null;
};

/**
 * What the button and menus show, or null for nothing. A running command keeps its own control until it
 * ends, though the agent's status changes on the way (a pausing agent reads as sleeping first).
 */
export function runControl(agent: AgentView, bridge: KairosBridge, state: RunState | null): RunControl | null {
  if (state?.phase.phase === "running") return { action: state.action, label: state.phase.label, title: COMMAND[state.action].title, busy: true, blocked: null, note: state.phase.label.toLowerCase() };
  if (state?.phase.phase === "review") return { action: state.action, label: "Needs a human", title: "Kairos could not tell whether this finished. Check the agent.", busy: true, blocked: null, note: "needs a human" };
  const offered = runAction(agent, bridge);
  if (offered === null) return null;
  const finished = ahead(agent, state);
  const action: RunAction = finished === null ? offered : finished === "pause" ? "play" : "pause";
  if (!mayRun(bridge, action)) return null;
  const blocked = runBlocked(agent, action);
  const note = finished === null ? null : finished === "pause" ? "paused" : "starting";
  if (action === "restart") return { action, label: "Restart agent", title: "Restart: this agent never started. Launch it again with its original prompt", busy: false, blocked, note };
  return action === "pause"
    ? { action, label: "Pause agent", title: blocked ?? "Pause this agent until you press Play", busy: false, blocked, note }
    : { action, label: "Play agent", title: blocked ?? "Play: continue this agent's conversation", busy: false, blocked, note };
}

/** The last failure, while the agent still offers the same action for the same generation. */
export function runFailure(agent: AgentView, bridge: KairosBridge, state: RunState | null): string | null {
  if (state?.phase.phase !== "failed" || runAction(agent, bridge) !== state.action) return null;
  const now = resumableRuntime(agent);
  return now !== null && keyOf(now) !== state.session ? null : state.phase.message;
}
