// Task mutations from the rail (KAI-091 contract, Lane 1 task.update). Each
// user action mints one command_id through runCommand and sends the revision
// the user saw as expected_revision. E_REVISION_CONFLICT never retries with a
// newer revision: the task is re-read so the card shows what changed, and the
// user decides (never a silent overwrite).
import { useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { runCommand } from "../commands.js";
import type { ListModel } from "../load.js";
import { updateAgentBody, updateTaskBody, type AgentChanges, type QueueAgent, type QueueTask, type TaskChanges } from "../api/tasks.js";
import { updateFailureMessage } from "./queue-view.js";

/** On E_REVISION_CONFLICT, currentRevision is the server's revision (details.current_revision) when it sent one. */
export type UpdateOutcome = { ok: true; task: QueueTask | null } | { ok: false; message: string; conflict: boolean; busy?: boolean; currentRevision?: number };

/** Tasks with a task.update in flight in this window: the card, the menus, and drag share one lock per task. */
const inFlight = new Set<string>();
export const BUSY_MESSAGE = "Another change to this task is still saving. Try again when it finishes.";
export const isUpdating = (taskId: string): boolean => inFlight.has(taskId);

/** Only the fields that differ from what the user sees; task.update never echoes current values. */
export function changedFields(task: QueueTask, changes: TaskChanges): TaskChanges {
  const current = task as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    const shown = field === "pinned" || field === "archived" ? current[field] === true : field === "summary" ? current[field] ?? null : current[field];
    if (shown !== value) out[field] = value;
  }
  return out as TaskChanges;
}

/**
 * One task.update. expectedRevision defaults to the shown task's revision; an
 * edit that started earlier (rename, summary) passes the revision it started
 * from, so a change made elsewhere mid-edit is a conflict, never overwritten.
 */
export async function runTaskUpdate(bridge: KairosBridge, model: ListModel, task: QueueTask, requested: TaskChanges, label: string, onRunning?: (label: string) => void, expectedRevision?: number): Promise<UpdateOutcome> {
  const changes = changedFields(task, requested);
  if (Object.keys(changes).length === 0) return { ok: true, task: null };
  const taskId = task.task_id;
  if (inFlight.has(taskId)) return { ok: false, message: BUSY_MESSAGE, conflict: false, busy: true };
  inFlight.add(taskId);
  const revision = expectedRevision ?? task.revision;
  // runCommand reports a failure as text; keep the last error's details for
  // the conflict's current_revision.
  let lastDetails: Record<string, unknown> | undefined;
  try {
    const phase = await runCommand({
      type: "task.update",
      progressLabel: label,
      call: async (type, body) => {
        try { return await bridge.ksp.call(type, body); } catch (error) {
          lastDetails = (error as { details?: Record<string, unknown> } | null)?.details;
          throw error;
        }
      },
      body: (commandId) => updateTaskBody(commandId, taskId, revision, changes),
      onPhase: (p) => { if (p.phase === "running") onRunning?.(p.label); },
    });
    if (phase.phase === "done") {
      const updated = (phase.body["task"] ?? null) as QueueTask | null;
      if (updated !== null) model.applyTask(updated);
      else model.commandSucceeded(taskId);
      return { ok: true, task: updated };
    }
    if (phase.phase === "review") return { ok: false, message: "Needs a human", conflict: false };
    if (phase.phase === "failed") {
      const failure = updateFailureMessage(phase.message);
      if (failure.conflict || phase.message.includes("E_TASK_CLOSED")) model.refreshTask(taskId);
      const current = lastDetails?.["current_revision"];
      return { ok: false, message: failure.text, conflict: failure.conflict, ...(failure.conflict && typeof current === "number" ? { currentRevision: current } : {}) };
    }
    return { ok: false, message: "The change did not finish.", conflict: false };
  } catch (error) {
    return { ok: false, message: (error as Error).message, conflict: false };
  } finally {
    inFlight.delete(taskId);
  }
}

/**
 * The revision an edit resumes from after a failed save: the conflict's
 * current_revision, else the revision the card shows now. Null means keep
 * the edit's original revision (a busy refusal sent nothing).
 */
export function resumeRevision(outcome: UpdateOutcome, shownRevision: number): number | null {
  if (outcome.ok || outcome.busy === true) return null;
  if (outcome.conflict) return outcome.currentRevision ?? shownRevision;
  return null;
}

/** One card's updater: the label while running and the last failure. The per-task lock lives in runTaskUpdate. */
export function useTaskUpdate(bridge: KairosBridge, model: ListModel, task: QueueTask) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const update = async (changes: TaskChanges, label = "Saving…", expectedRevision?: number): Promise<UpdateOutcome> => {
    setMessage(null);
    const outcome = await runTaskUpdate(bridge, model, task, changes, label, setBusy, expectedRevision);
    if (outcome.ok || outcome.busy !== true) setBusy(null);
    if (!outcome.ok) setMessage(outcome.message);
    return outcome;
  };
  return { update, busy, message, setMessage };
}

/**
 * agent.update (KAI-091 Wave 2, Lane 10): rename or describe an agent with
 * the revision the edit started from. Shares the per-row lock and the
 * conflict rule with task.update: a conflict re-reads the agent and reports
 * the server's current_revision; nothing is retried with a newer revision.
 */
export async function runAgentUpdate(bridge: KairosBridge, model: ListModel, agent: QueueAgent, requested: AgentChanges, expectedRevision: number, onRunning?: (label: string) => void, progressLabel = "Renaming…"): Promise<UpdateOutcome> {
  const changes: AgentChanges = {};
  if (requested.title !== undefined && requested.title !== (agent.title ?? null)) changes.title = requested.title;
  if (requested.description !== undefined && requested.description !== (agent.description ?? null)) changes.description = requested.description;
  // KAI-125: the Supervise resolve button records how the user resolved the agent.
  if (requested.resolution !== undefined && requested.resolution !== (agent.resolution ?? null)) changes.resolution = requested.resolution;
  // KAI-236: a hand-over is always sent: the agent that gives the role up changes even when this one already has it.
  // So is an appointment of an agent that only launched as the orchestrator: it tells the task's other agents.
  if (requested.role !== undefined && (requested.role_from !== undefined || requested.role !== (agent.role ?? "engineering") || (requested.role === "orchestrator" && agent.role_source !== "appointed"))) {
    changes.role = requested.role;
    if (requested.role_from !== undefined) changes.role_from = requested.role_from;
  }
  if (Object.keys(changes).length === 0) return { ok: true, task: null };
  const key = `agent:${agent.agent_id}`;
  if (inFlight.has(key)) return { ok: false, message: BUSY_MESSAGE, conflict: false, busy: true };
  inFlight.add(key);
  let lastDetails: Record<string, unknown> | undefined;
  try {
    const phase = await runCommand({
      type: "agent.update",
      progressLabel,
      call: async (type, body) => {
        try { return await bridge.ksp.call(type, body); } catch (error) {
          lastDetails = (error as { details?: Record<string, unknown> } | null)?.details;
          throw error;
        }
      },
      body: (commandId) => updateAgentBody(commandId, agent.agent_id, expectedRevision, changes),
      onPhase: (p) => { if (p.phase === "running") onRunning?.(p.label); },
    });
    if (phase.phase === "done") {
      const updated = (phase.body["agent"] ?? null) as QueueAgent | null;
      if (updated !== null) model.applyAgent(updated);
      else model.refreshAgent(agent.agent_id);
      return { ok: true, task: null };
    }
    if (phase.phase === "review") return { ok: false, message: "Needs a human", conflict: false };
    if (phase.phase === "failed") {
      const failure = updateFailureMessage(phase.message);
      const conflict = phase.message.includes("E_REVISION_CONFLICT");
      if (conflict) model.refreshAgent(agent.agent_id);
      const current = lastDetails?.["current_revision"];
      const conflictText = changes.role !== undefined ? "This agent changed elsewhere. Try again." : changes.resolution !== undefined ? "This agent changed elsewhere. Look at it again, then resolve it." : "This agent was renamed elsewhere. Your text is kept; save again to replace that name.";
      return { ok: false, conflict, message: conflict ? conflictText : failure.text,
        ...(conflict && typeof current === "number" ? { currentRevision: current } : {}) };
    }
    return { ok: false, message: "The change did not finish.", conflict: false };
  } catch (error) {
    return { ok: false, message: (error as Error).message, conflict: false };
  } finally {
    inFlight.delete(key);
  }
}
