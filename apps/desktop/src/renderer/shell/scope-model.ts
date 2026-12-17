// KAI-241: what the title's search lists: the project's main branch, always first, then tasks. Pure.
import { isAppProject } from "@kairos/domain/project-rules";
import { fuzzyMatch } from "../commands/fuzzy.js";
import type { ListState } from "../load.js";
import { taskHandle } from "../queue/queue-view.js";

export type ScopeOption =
  | { kind: "project"; id: string; name: string }
  | { kind: "task"; id: string; handle: string; title: string; closed: boolean };

/** The most tasks one search lists. */
export const SCOPE_TASKS_MAX = 50;

/**
 * The shown project stays on top whatever the query; under All every project is offered, filtered
 * by the query. Without a query the open tasks keep the queue's order; with one, completed tasks
 * join (once loaded) and the best match leads.
 */
export function scopeOptions(state: Pick<ListState, "projects" | "selectedProjectId" | "tasks" | "closedTasks">, query: string): ScopeOption[] {
  const searching = query.trim() !== "";
  const all = isAppProject(state.selectedProjectId);
  const projects = state.projects
    .filter((p) => !isAppProject(p.project_id) && (all ? fuzzyMatch(query, p.name) !== null : p.project_id === state.selectedProjectId))
    .map((p): ScopeOption => ({ kind: "project", id: p.project_id, name: p.name }));
  const rows = [...state.tasks.map((task) => ({ task, closed: false })), ...(searching ? (state.closedTasks ?? []).map((task) => ({ task, closed: true })) : [])];
  const tasks = rows.flatMap(({ task, closed }, order) => {
    const handle = taskHandle(task);
    const title = task.title?.trim() || "Untitled task";
    const match = fuzzyMatch(query, `${handle} ${title}`);
    return match === null ? [] : [{ option: { kind: "task", id: task.task_id, handle, title, closed } as const, score: match.score, order }];
  });
  if (searching) tasks.sort((a, b) => b.score - a.score || a.order - b.order);
  return [...projects, ...tasks.slice(0, SCOPE_TASKS_MAX).map((t) => t.option)];
}

/** The row Enter picks first: the best task while searching, else the top row. */
export function firstActive(options: readonly ScopeOption[], query: string): number {
  const task = query.trim() === "" ? -1 : options.findIndex((o) => o.kind === "task");
  return task === -1 ? 0 : task;
}
