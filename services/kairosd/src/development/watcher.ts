// KAI-110 lane 1: reconcile on task events. kairosd follows the committed event log from the head
// it sees at start, and each `task.created` or `task.updated` reconciles that task's project
// (the process's deterministic `reconcile`, which writes only on change). Off the request path.
import { DEVELOPMENT_TASK_PROJECTS_QUERY } from "./storage.js";

type EventPage = { floor: number; head: number; pending: number; events: { seq: number; aggregate_id: string; type: string }[] };
export interface WatcherStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export const TASK_EVENT_TYPES = ["task.created", "task.updated"] as const;

export interface DevelopmentWatcher {
  /** Reads new task events now and reconciles their projects; resolves when done. */
  poll(): Promise<void>;
  stop(): void;
}

export async function startDevelopmentWatcher(options: {
  storage: WatcherStorage;
  reconcile: (projectId: string) => Promise<unknown>;
  pollMs?: number;
  trace?: (event: string, fields: object) => void;
}): Promise<DevelopmentWatcher> {
  const trace = options.trace ?? (() => {});
  let cursor = (await options.storage.query<{ head: number }>("events.bounds")).head;
  let running: Promise<void> | null = null;
  let stopped = false;
  async function once(): Promise<void> {
    for (;;) {
      const page = await options.storage.query<EventPage>("events.after", { after: cursor, limit: 256, pendingLimit: 1, types: [...TASK_EVENT_TYPES] });
      if (page.events.length === 0) {
        cursor = Math.max(cursor, page.head);
        return;
      }
      cursor = page.events[page.events.length - 1]!.seq;
      const taskIds = [...new Set(page.events.map((e) => e.aggregate_id))];
      const rows = await options.storage.query<{ id: string; project_id: string }[]>(DEVELOPMENT_TASK_PROJECTS_QUERY, { task_ids: taskIds });
      for (const projectId of new Set(rows.map((r) => r.project_id))) {
        try {
          await options.reconcile(projectId);
        } catch (error) {
          trace("development.reconcile_failed", { project_id: projectId, message: (error as Error).message.slice(0, 200) });
        }
      }
    }
  }
  const poll = (): Promise<void> => {
    running ??= once().catch((error: unknown) => trace("development.watch_failed", { message: (error as Error).message.slice(0, 200) })).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(() => { if (!stopped) void poll(); }, options.pollMs ?? 1_000);
  timer.unref();
  return { poll, stop: () => { stopped = true; clearInterval(timer); } };
}
