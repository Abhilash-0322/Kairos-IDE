// KAI-119, outline 3.4 (M16 compact mode, M13 window management): the compact
// queue window. Mobile counterpart: mobile/TasksScreen.tsx (the phone's queue).
// A separate app window, not a Dockview popout (master plan
// popout scope decision A), showing the selected project's open, unarchived
// tasks in queue order, each with its agents' status pills and open attention
// counts. It loads through the same ListModel as the rail (snapshot, then
// event.subscribe; no polling), and Rust gives its webview a read-only relay
// (ksp::policy::QUEUE_CONTROL_REQUESTS): it never mutates, launches, or opens
// a terminal. Clicking a row brings the workbench forward.
import { useEffect, useMemo, useState } from "react";
import type { AgentView, AttentionRecord } from "@kairos/ksp/ksp";
import { attentionCounts, attentionTone, formatStateAge, leadAttention, statusTone, urgentTone, type StatusTone } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import { useListState, useNow } from "../hooks.js";
import { ListModel, type ListState } from "../load.js";
import type { QueueTask } from "../api/tasks.js";
import { agentDisplayTitle } from "./agent-labels.js";
import { isArchivedAgent } from "../supervise/model.js";
import { sortTasks, statusLabel, taskHandle, unarchived } from "./queue-view.js";

/** KAI-127: records that still call for the user (a viewed finished turn does not). */
const countedRecords = (records: readonly AttentionRecord[] | undefined): number => (records ?? []).filter(attentionCounts).length;
/** KAI-127: the color of an agent's most urgent record, or null when none counts. */
const recordTone = (records: readonly AttentionRecord[] | undefined): StatusTone | null => {
  const lead = leadAttention(records);
  return lead === null ? null : attentionTone(lead);
};

export type CompactAgent = { agentId: string; title: string; tone: StatusTone; status: string };
/** `attentionTone` is the most urgent counted record's color across the task's agents (KAI-127). */
export type CompactRow = { taskId: string; handle: string; title: string; status: string; pinned: boolean; attention: number; attentionTone: StatusTone | null; agents: CompactAgent[] };

/** The rows the compact queue shows: open, unarchived tasks in the rail's queue order (pinned first). */
export function compactRows(state: Pick<ListState, "tasks" | "stale">, now: number): CompactRow[] {
  return sortTasks(unarchived(state.tasks), "queue").map((task: QueueTask) => {
    // KAI-172: archived agents (sleeping or cancelled for a while, or resolved) leave the popout too.
    const agents = (task.agents ?? []).filter((agent) => !isArchivedAgent(agent, now)) as AgentView[];
    return {
      taskId: task.task_id,
      handle: taskHandle(task),
      title: task.title,
      status: task.status,
      pinned: task.pinned === true,
      attention: agents.reduce((n, a) => n + countedRecords(a.attention), 0),
      attentionTone: agents.reduce<StatusTone | null>((tone, a) => urgentTone(tone, recordTone(a.attention)), null),
      agents: agents.map((agent) => {
        const status = agent.status == null ? null : state.stale ? { ...agent.status, stale: true } : agent.status;
        return {
          agentId: agent.agent_id,
          title: agentDisplayTitle(agent, { title: task.title, agentCount: agents.length }),
          tone: statusTone(status, agent.attention),
          status: status === null ? "status unknown" : formatStateAge(status, now, agent.attention),
        };
      }),
    };
  });
}

/** Header counts: open tasks, and the attention records that still call for the user, with the most urgent color. */
export function compactCounts(rows: readonly CompactRow[]): { tasks: number; attention: number; attentionTone: StatusTone | null } {
  return { tasks: rows.length, attention: rows.reduce((n, r) => n + r.attention, 0), attentionTone: rows.reduce<StatusTone | null>((tone, r) => urgentTone(tone, r.attentionTone), null) };
}

export function CompactQueue(props: { model: ListModel; onOpen?: (taskId: string) => void }) {
  const state = useListState(props.model);
  const now = useNow();
  const rows = compactRows(state, now);
  const counts = compactCounts(rows);
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId);
  return (
    <div className="compact-queue" data-phase={state.phase}>
      <header className="compact-queue-head">
        {state.projects.length > 1 ? (
          <select aria-label="Project" value={state.selectedProjectId ?? ""} onChange={(e) => void props.model.selectProject(e.target.value)}>
            {state.projects.map((p) => <option key={p.project_id} value={p.project_id}>{p.name}</option>)}
          </select>
        ) : <span className="compact-queue-project">{project?.name ?? "Kairos"}</span>}
        <span className="compact-queue-counts">{counts.tasks} open{counts.attention > 0 ? <span className={`fq-attention tone-${counts.attentionTone ?? "needs-you"}`}> · {counts.attention} attention</span> : null}</span>
      </header>
      {state.phase === "failed" ? (
        <div className="pane-empty compact-queue-empty" role="alert">
          {state.error ?? "Coordinator unavailable"}
          <button type="button" onClick={() => void props.model.load()}>Retry</button>
        </div>
      ) : state.phase !== "ready" && rows.length === 0 ? (
        <div className="pane-empty compact-queue-empty">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="pane-empty compact-queue-empty">No open tasks</div>
      ) : (
        <ul className="compact-queue-list" aria-label="Queue">
          {rows.map((row) => (
            <li key={row.taskId}>
              <button type="button" className={`compact-queue-row${row.attention > 0 ? " needs-attention" : ""}`} onClick={() => props.onOpen?.(row.taskId)} title="Show in the workbench">
                <span className="compact-queue-title">
                  {row.pinned ? <span className="compact-queue-pin" aria-label="Pinned">★</span> : null}
                  <span className="compact-queue-handle">{row.handle}</span> {row.title}
                </span>
                <span className="compact-queue-meta">
                  <span className={`fq-badge status-${row.status}`}>{statusLabel(row.status)}</span>
                </span>
                {row.agents.length > 0 ? (
                  <span className="compact-queue-agents">
                    {row.agents.map((a) => <span key={a.agentId} className={`status fq-status-pill tone-${a.tone}`} title={`${a.title}: ${a.status}`}>{a.title}</span>)}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {state.stale && state.phase === "ready" ? <footer className="compact-queue-stale">Not live: reopen the window to resubscribe</footer> : null}
    </div>
  );
}

/** Compact windows have no launch controls and their relay deliberately excludes capacity.get. */
export const createCompactQueueModel = (bridge: KairosBridge): ListModel => new ListModel(bridge, { hostSlots: false });

/** The compact queue window's root: its own ListModel over its own relay connection. */
export function CompactQueueApp(props: { bridge: KairosBridge }) {
  const model = useMemo(() => createCompactQueueModel(props.bridge), [props.bridge]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void model.load();
    return () => model.dispose();
  }, [model]);
  const focus = props.bridge.windows?.focusWorkbench;
  return (
    <>
      <CompactQueue model={model} {...(focus === undefined ? {} : { onOpen: () => { setError(null); focus().catch((e: unknown) => setError((e as Error).message)); } })} />
      {error !== null ? <div className="compact-queue-error" role="alert">{error}</div> : null}
    </>
  );
}
