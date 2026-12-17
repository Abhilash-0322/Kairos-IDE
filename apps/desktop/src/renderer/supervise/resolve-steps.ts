// KAI-125 resolve steps over KSP (moved from SupervisePanel.tsx by KAI-296, so the queue's agent
// rows resolve agents with the same commands as the Supervise panes).
import { runCommand } from "../commands.js";
import type { KairosBridge } from "../bridge.js";
import type { ListModel } from "../load.js";
import type { AgentResolution, QueueAgent, QueueTask, TaskChanges } from "../api/tasks.js";
import { runAgentUpdate, runTaskUpdate } from "../queue/task-commands.js";
import { isLive } from "./model.js";
import { RESOLVE_GRACE_MS, RESOLVE_WAIT_MS, type ResolveSteps } from "./resolve.js";

const findTask = (model: ListModel, taskId: string): QueueTask | null =>
  ([...model.current.tasks, ...(model.current.closedTasks ?? [])] as QueueTask[]).find((task) => task.task_id === taskId) ?? null;

const findAgent = (model: ListModel, agentId: string): QueueAgent | null => {
  for (const task of [...model.current.tasks, ...(model.current.closedTasks ?? [])]) {
    const agent = (task.agents ?? []).find((a) => a.agent_id === agentId);
    if (agent !== undefined) return agent as QueueAgent;
  }
  return null;
};

/** The resolve steps over KSP: the same commands the agent pane and the rail send. */
export function resolveSteps(bridge: KairosBridge, model: ListModel): ResolveSteps {
  return {
    async terminate(agent) {
      const runtime = (findAgent(model, agent.agent_id) ?? agent).runtime;
      if (runtime === null) return { ok: true };
      const phase = await runCommand({
        type: "session.terminate",
        progressLabel: "Ending…",
        call: (type, body) => bridge.ksp.call(type, body),
        body: (commandId) => ({ command_id: commandId, ...runtime, grace_ms: RESOLVE_GRACE_MS }),
        onPhase: () => {},
      });
      if (phase.phase === "done") {
        // Degraded mode only: the list re-reads now and after the grace, when the ended state lands.
        model.commandSucceeded(agent.task_id, RESOLVE_GRACE_MS + 1_000);
        return { ok: true };
      }
      return { ok: false, message: phase.phase === "failed" ? phase.message : phase.phase === "review" ? "Needs a human" : "The command did not finish." };
    },
    waitEnded(agentId) {
      return new Promise((resolve) => {
        const ended = () => { const agent = findAgent(model, agentId); return agent === null || !isLive(agent); };
        if (ended()) { resolve(); return; }
        let off: () => void = () => {};
        const timer = setTimeout(() => { off(); resolve(); }, RESOLVE_WAIT_MS);
        off = model.subscribe(() => { if (ended()) { clearTimeout(timer); off(); resolve(); } });
      });
    },
    async resolveAgent(agent, resolution: AgentResolution) {
      const latest = findAgent(model, agent.agent_id) ?? agent;
      const outcome = await runAgentUpdate(bridge, model, latest, { resolution }, latest.revision ?? 0, undefined, "Resolving…");
      if (!outcome.ok) return { ok: false, message: outcome.message };
      const marked = findAgent(model, agent.agent_id);
      return marked !== null && isLive(marked) ? { ok: true, live: true } : { ok: true };
    },
    async updateTask(taskId: string, changes: TaskChanges, label: string) {
      const task = findTask(model, taskId);
      if (task === null) return { ok: false, message: "The task is no longer in the list." };
      const outcome = await runTaskUpdate(bridge, model, task, changes, label);
      return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
    },
  };
}
