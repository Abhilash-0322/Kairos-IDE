// Storage handler module for the Canvas group (M19, docs/modules/m19-canvas.md). It runs inside
// the storage reader worker, so it imports nothing from kairosd. `canvas.task` resolves a task ID
// or key (case-insensitive) to its row; the canvas service turns the key into the session folder.

/** Pass this in `openStorage`'s `handlerModules`. */
export const CANVAS_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;
export const CANVAS_TASK_QUERY = "canvas.task";

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
}

export type CanvasTaskRow = { id: string; key: string; project_id: string };

export const handlers = {};

/** A store migrated only part way (before 0029) has no task_key_aliases. */
const hasAliasTable = (db: QueryDb): boolean => db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined;

export const queries = {
  [CANVAS_TASK_QUERY](db: QueryDb, raw: unknown): CanvasTaskRow | null {
    const ref = (raw as { ref: string }).ref;
    // KAI-156 lane F: a former key (task_key_aliases) names the task too; its current key comes back.
    return (db.get("SELECT id, key, project_id FROM tasks WHERE id = ? OR upper(key) = upper(?) LIMIT 1", ref, ref)
      ?? (!hasAliasTable(db) ? undefined : db.get("SELECT t.id, t.key, t.project_id FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE upper(a.key) = upper(?) LIMIT 1", ref))
      ?? null) as CanvasTaskRow | null;
  },
};
