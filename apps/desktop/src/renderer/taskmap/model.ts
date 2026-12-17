// KAI-130: pure view logic for the task map views (dependency tree, Kanban
// board, grid list) that open over the workbench from the queue rail. No
// React and no I/O beyond small remembered preferences (guarded
// localStorage), so node tests cover it directly.
import type { QueueTask } from "../api/tasks.js";
import { CLOSED_STATUSES, OPEN_STATUSES, isArchived, isOpenStatus, matchesSearch, sortTasks, statusLabel } from "../queue/queue-view.js";
import type { GraphEdge, Orientation } from "./tree-layout.js";

export type TaskMapView = "tree" | "board" | "grid";
export const TASK_MAP_VIEWS: readonly TaskMapView[] = ["tree", "board", "grid"];
/** Short tab labels (the rail's row is 300 px). */
export const TASK_MAP_LABELS: Record<TaskMapView, string> = { tree: "Tree", board: "Board", grid: "Grid" };
export const TASK_MAP_TITLES: Record<TaskMapView, string> = { tree: "Dependency tree", board: "Kanban board", grid: "Grid list" };
export const TASK_MAP_HINTS: Record<TaskMapView, string> = {
  tree: "Dependency tree: tasks laid out by what they wait on",
  board: "Kanban board: tasks in status columns; drag a card to change its status",
  grid: "Grid list: every task as a card, grouped by status",
};

/** Which tasks a view shows: open ones, or open and closed (closed ones dimmed). */
export type MapScope = "open" | "all";

// ----------------------------------------------------------------------- remembered choices

export type TaskMapPrefs = { scope: MapScope; orientation: Orientation };
const PREFS_KEY = "kairos.taskmap.prefs";
export const DEFAULT_PREFS: TaskMapPrefs = { scope: "all", orientation: "lr" };

/** This device's last choices (a convenience: a lost value falls back to the defaults). */
export function readPrefs(): TaskMapPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    const value = raw == null ? {} : JSON.parse(raw) as Record<string, unknown>;
    return {
      scope: value["scope"] === "open" ? "open" : "all",
      orientation: value["orientation"] === "tb" ? "tb" : "lr",
    };
  } catch { return DEFAULT_PREFS; }
}
export function savePrefs(prefs: TaskMapPrefs): void {
  try { globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* a per-device convenience */ }
}

// ----------------------------------------------------------------------- shared

/** "KAI-7" before "KAI-12": the key's prefix, then its number; tasks without a key last, by id. */
export function byKey(a: QueueTask, b: QueueTask): number {
  const parse = (t: QueueTask) => {
    const m = /^(.*?)(\d+)$/.exec(t.key ?? "");
    return m === null ? { prefix: t.key ?? "￿", n: Number.MAX_SAFE_INTEGER } : { prefix: m[1]!, n: Number(m[2]) };
  };
  const pa = parse(a), pb = parse(b);
  return pa.prefix < pb.prefix ? -1 : pa.prefix > pb.prefix ? 1 : pa.n - pb.n || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0);
}

/** Every unarchived task the view can show: open ones, then (once loaded) closed ones; one entry per id. */
export function mapTasks(open: readonly QueueTask[], closed: readonly QueueTask[] | null, scope: MapScope): QueueTask[] {
  const seen = new Set<string>();
  const out: QueueTask[] = [];
  for (const task of [...open, ...(scope === "all" ? closed ?? [] : [])]) {
    if (seen.has(task.task_id) || isArchived(task)) continue;
    if (scope === "open" && !isOpenStatus(task.status)) continue;
    seen.add(task.task_id);
    out.push(task);
  }
  return out;
}

const upperKey = (task: QueueTask): string | null => (typeof task.key === "string" && task.key !== "" ? task.key.toUpperCase() : null);

/**
 * What blocks each task: the prerequisites (by task id) it waits on that are
 * still open. Dependencies are keyed by task key (development process).
 */
export function openPrerequisites(all: readonly QueueTask[], dependencies: Readonly<Record<string, readonly string[]>> | null): Map<string, QueueTask[]> {
  const byKeyMap = new Map<string, QueueTask>();
  for (const t of all) { const k = upperKey(t); if (k !== null) byKeyMap.set(k, t); }
  const out = new Map<string, QueueTask[]>();
  if (dependencies === null) return out;
  for (const task of all) {
    const key = upperKey(task);
    if (key === null) continue;
    const open = (dependencies[key] ?? []).map((k) => byKeyMap.get(k.toUpperCase())).filter((t): t is QueueTask => t !== undefined && isOpenStatus(t.status) && !isArchived(t));
    if (open.length > 0) out.set(task.task_id, open);
  }
  return out;
}

// ----------------------------------------------------------------------- dependency tree

export type TreeGraph = {
  /** Shown tasks in key order (the layout's tie-break order). */
  tasks: QueueTask[];
  /** Prerequisite → dependent, by task id, between shown tasks. */
  edges: GraphEdge[];
  /** Prerequisites (by key) that are not shown: closed (in Open scope), archived, or not loaded. */
  hidden: Map<string, string[]>;
};

/**
 * The tree's graph. In "all" scope a closed task joins only when it has an
 * edge; closed tasks without dependencies would bury the open ones. Search
 * highlights in the view rather than filtering, so the graph stays whole.
 */
export function treeGraph(open: readonly QueueTask[], closed: readonly QueueTask[] | null, dependencies: Readonly<Record<string, readonly string[]>> | null, scope: MapScope): TreeGraph {
  const candidates = mapTasks(open, closed, scope);
  const byKeyMap = new Map<string, QueueTask>();
  for (const t of candidates) { const k = upperKey(t); if (k !== null) byKeyMap.set(k, t); }
  const edges: GraphEdge[] = [];
  const hidden = new Map<string, string[]>();
  const linked = new Set<string>();
  for (const [dependentKey, prereqs] of Object.entries(dependencies ?? {})) {
    const dependent = byKeyMap.get(dependentKey.toUpperCase());
    for (const prereqKey of prereqs) {
      const prereq = byKeyMap.get(prereqKey.toUpperCase());
      if (dependent !== undefined && prereq !== undefined && prereq.task_id !== dependent.task_id) {
        edges.push({ from: prereq.task_id, to: dependent.task_id });
        linked.add(prereq.task_id); linked.add(dependent.task_id);
      } else if (dependent !== undefined && prereq === undefined) {
        if (!hidden.has(dependent.task_id)) hidden.set(dependent.task_id, []);
        hidden.get(dependent.task_id)!.push(prereqKey.toUpperCase());
      }
    }
  }
  const shown = candidates.filter((t) => isOpenStatus(t.status) || linked.has(t.task_id));
  const ids = new Set(shown.map((t) => t.task_id));
  return {
    tasks: shown.sort(byKey),
    edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
    hidden,
  };
}

/** Every task upstream (what it waits on) and downstream (what waits on it) of one task, through the given edges. */
export function lineage(taskId: string, edges: readonly GraphEdge[]): { up: Set<string>; down: Set<string> } {
  const walk = (start: string, next: (id: string) => string[]) => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) for (const n of next(stack.pop()!)) if (!seen.has(n) && n !== taskId) { seen.add(n); stack.push(n); }
    return seen;
  };
  const preds = new Map<string, string[]>(), succs = new Map<string, string[]>();
  for (const e of edges) {
    if (!preds.has(e.to)) preds.set(e.to, []);
    if (!succs.has(e.from)) succs.set(e.from, []);
    preds.get(e.to)!.push(e.from); succs.get(e.from)!.push(e.to);
  }
  return { up: walk(taskId, (id) => preds.get(id) ?? []), down: walk(taskId, (id) => succs.get(id) ?? []) };
}

// ----------------------------------------------------------------------- Kanban board

export type BoardStatus = (typeof OPEN_STATUSES)[number] | (typeof CLOSED_STATUSES)[number];
export const BOARD_STATUSES: readonly BoardStatus[] = [...OPEN_STATUSES, ...CLOSED_STATUSES];
export type BoardColumn = { status: BoardStatus; title: string; tasks: QueueTask[]; closed: boolean };

/**
 * Status columns. Open columns keep the queue order (pinned first), so the
 * board reads like the Focus list; closed columns show the latest change first.
 */
export function boardColumns(open: readonly QueueTask[], closed: readonly QueueTask[] | null, query: string): BoardColumn[] {
  const tasks = mapTasks(open, closed, "all").filter((t) => matchesSearch(t, query));
  return BOARD_STATUSES.map((status) => {
    const isClosed = !isOpenStatus(status);
    const inColumn = tasks.filter((t) => t.status === status);
    return { status, title: statusLabel(status), tasks: sortTasks(inColumn, isClosed ? "updated" : "queue"), closed: isClosed };
  });
}

export type BoardMove =
  | { kind: "none" }
  | { kind: "update"; status: BoardStatus; label: string }
  /** Cancelling asks first, as the card's Cancel task does. */
  | { kind: "confirm-cancel"; label: string }
  | { kind: "refused"; reason: string };

/**
 * What dropping a card on a column does, by kairosd's task rules
 * (domain/states.ts taskTransition): an open task moves anywhere; a closed
 * task only reopens (to an open status); closed to the other closed status is
 * refused.
 */
export function boardMove(task: QueueTask, to: BoardStatus): BoardMove {
  if (task.status === to) return { kind: "none" };
  const fromOpen = isOpenStatus(task.status);
  if (!fromOpen && !isOpenStatus(to)) return { kind: "refused", reason: `${statusLabel(task.status)} tasks only reopen; drag it to Backlog, In progress, or QA first.` };
  if (to === "cancelled") return { kind: "confirm-cancel", label: "Cancelling…" };
  const label = !fromOpen ? "Reopening…" : to === "resolved" ? "Completing…" : "Moving…";
  return { kind: "update", status: to, label };
}

// ----------------------------------------------------------------------- grid list

export type GridGroup = { status: BoardStatus; title: string; tasks: QueueTask[] };

/** Grid sections in working order: In progress, QA, Backlog, then (All scope) Resolved and Cancelled. */
export function gridGroups(open: readonly QueueTask[], closed: readonly QueueTask[] | null, scope: MapScope, query: string): GridGroup[] {
  const order: BoardStatus[] = ["in-progress", "qa", "backlog", ...(scope === "all" ? (["resolved", "cancelled"] as const) : [])];
  const tasks = mapTasks(open, closed, scope).filter((t) => matchesSearch(t, query));
  return order
    .map((status) => ({ status, title: statusLabel(status), tasks: sortTasks(tasks.filter((t) => t.status === status), isOpenStatus(status) ? "queue" : "updated") }))
    .filter((g) => g.tasks.length > 0);
}

/** "3h ago"-style age of an RFC 3339 time against the local clock; "" when unknown. */
export function ageText(iso: string | undefined | null, now: number): string {
  if (iso == null || iso === "") return "";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
