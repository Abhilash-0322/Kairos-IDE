// KAI-122 lane D: the task under review, large in the window toolbar. Review and Prototype
// close the queue rail (lane C), so the badge sits right of the queue toggle and left of the
// mode title and names the task whose agent the mode shows: the controller's shownAgentId (the
// agent of Review's Changes list or Prototype's workspace tree), resolved to its task through the
// list model. An agent pick retargets that list, and the badge with it.
// The badge is a button: one click opens the search for another task or the project (KAI-241,
// ScopePicker.tsx), whose last row still shows the queue rail.
import type { ListState } from "../load.js";
import type { WorkMode } from "../workbench/intents.js";
import { taskHandle } from "../queue/queue-view.js";

/** What the badge shows: the task's key (or short ID) and title. */
export type BadgeTask = { readonly taskId: string; readonly handle: string; readonly title: string };

/**
 * The task that owns the agent, searched in the open tasks and then the closed ones (a
 * reviewed task may already be resolved). Null without an agent, or when the list does not
 * hold its task (not loaded yet, or another project's agent).
 */
export function badgeTask(state: Pick<ListState, "tasks" | "closedTasks">, agentId: string | null): BadgeTask | null {
  if (agentId === null) return null;
  for (const list of [state.tasks, state.closedTasks ?? []]) {
    const task = list.find((t) => t.agents?.some((a) => a.agent_id === agentId));
    if (task !== undefined) return { taskId: task.task_id, handle: taskHandle(task), title: task.title?.trim() || "Untitled task" };
  }
  return null;
}

/** KAI-179: the task by its ID, for Review of a task with no agent (the controller's shownTaskId). */
export function badgeTaskById(state: Pick<ListState, "tasks" | "closedTasks">, taskId: string | null): BadgeTask | null {
  if (taskId === null) return null;
  for (const list of [state.tasks, state.closedTasks ?? []]) {
    const task = list.find((t) => t.task_id === taskId);
    if (task !== undefined) return { taskId: task.task_id, handle: taskHandle(task), title: task.title?.trim() || "Untitled task" };
  }
  return null;
}

/**
 * KAI-183, KAI-241: the project Review's project layout shows (no task picked, the project picked, or
 * a project file opened from Settings). The
 * badge reads "Project" and its name; taskId stays empty, since no task is shown.
 */
export function badgeProject(state: Pick<ListState, "projects">, projectId: string | null): BadgeTask | null {
  if (projectId === null) return null;
  const project = state.projects.find((p) => p.project_id === projectId);
  return { taskId: "", handle: "Project", title: project?.name?.trim() || "Project files" };
}

const VERBS: Record<WorkMode, string> = { supervise: "Supervising", review: "Reviewing", prototype: "Prototyping" };

/** The accessible name: what the user is looking at, then what a click does. */
export function taskBadgeLabel(task: BadgeTask | null, mode: WorkMode): string {
  return task === null ? "No task selected. Switch task or project" : `${VERBS[mode]} ${task.handle}: ${task.title}. Switch task or project`;
}

/** The tooltip: the full key and title (the title may be cut off on screen), then the action. */
export function taskBadgeTooltip(task: BadgeTask | null): string {
  return task === null ? "No task selected: click to pick a task or the project" : `${task.handle}: ${task.title}\nClick to switch task or project`;
}

export function TaskBadge(props: { task: BadgeTask | null; mode: WorkMode; open?: boolean; onOpen: () => void }) {
  const { task } = props;
  return (
    <button type="button" className={task === null ? "task-badge empty" : "task-badge"} data-task-id={task?.taskId || undefined}
      aria-label={taskBadgeLabel(task, props.mode)} title={taskBadgeTooltip(task)} aria-haspopup="dialog" aria-expanded={props.open ?? false} onClick={props.onOpen}>
      {task === null ? <span className="task-badge-title">No task selected</span> : (
        <>
          <span className="task-badge-key">{task.handle}</span>
          <span className="task-badge-title">{task.title}</span>
        </>
      )}
    </button>
  );
}
