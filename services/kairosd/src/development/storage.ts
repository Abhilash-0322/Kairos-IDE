// KAI-110 lane 1: storage handler module for the Development group. It runs inside the storage
// writer and reader workers, so it imports nothing from kairosd.
//
// - `development.record_result` commits the M4 section 7 receipt of a `development.mutate` whose
//   file effect is already on disk, and appends `development.updated` (project aggregate) when the
//   mutation changed the file's bytes. A retry with the same command_id replays it.
// - `development.updated` (apply, no receipt) appends the same event after a write no command
//   receipts: the reconcile `development.get` and task events run.
// - `development.project` reads a project and its primary repository path on this machine.
// - `development.tickets` reads every task of a project with the facts the process needs.
// - `development.task_projects` maps task ids to their project ids (the task-event watcher).
// - `development.receipt` reads a receipt back.
// - `development.key_aliases` maps a project's former task keys to current ones (KAI-156 lane F).

/** Pass this in `openStorage`'s `handlerModules`. */
export const DEVELOPMENT_HANDLER_MODULE = new URL("./storage.js", import.meta.url).href;
export const DEVELOPMENT_RECORD_COMMAND = "development.record_result";
export const DEVELOPMENT_UPDATED_APPLY = "development.updated";
export const DEVELOPMENT_PROJECT_QUERY = "development.project";
export const DEVELOPMENT_TICKETS_QUERY = "development.tickets";
export const DEVELOPMENT_TASK_PROJECTS_QUERY = "development.task_projects";
export const DEVELOPMENT_RECEIPT_QUERY = "development.receipt";
export const DEVELOPMENT_CONCEPT_PROMPTS_QUERY = "development.concept_prompts";
export const DEVELOPMENT_UPDATED_EVENT = "development.updated";
/** KAI-156 lane F: former key -> current key for a project's rekeyed tasks (task_key_aliases). */
export const DEVELOPMENT_KEY_ALIASES_QUERY = "development.key_aliases";

/** A store migrated only part way (before 0029) has no task_key_aliases. */
const hasAliasTable = (db: QueryDb): boolean => db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined;

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}
interface EventTx {
  appendEvent(type: string, aggregate: { type: string; id: string }, payload: unknown): number;
}

/** The `development.updated` payload. */
export type DevelopmentUpdatedPayload = { project_id: string; enabled: boolean; phase: string };
export type ProjectRow = { project: { id: string; name: string } | null; repository_path: string | null };
/** One stored user prompt the concept record may need (user_prompts joined to its task). */
export type ConceptPromptRow = { task_key: string; provider: string; received_at: number; sha256: string; text: string; truncated: number };
export type KeyAliasRow = { alias: string; key: string };
export type TicketRow = { key: string; title: string; summary: string | null; status: string; updated_at: number };

function appendUpdated(tx: EventTx, event: DevelopmentUpdatedPayload): void {
  tx.appendEvent(DEVELOPMENT_UPDATED_EVENT, { type: "project", id: event.project_id }, event);
}

export const handlers = {
  [DEVELOPMENT_RECORD_COMMAND](tx: EventTx, args: { result: unknown; event: DevelopmentUpdatedPayload | null }): unknown {
    if (args.event !== null) appendUpdated(tx, args.event);
    return args.result;
  },
  [DEVELOPMENT_UPDATED_APPLY](tx: EventTx, args: { event: DevelopmentUpdatedPayload }): unknown {
    appendUpdated(tx, args.event);
    return null;
  },
};

export const queries = {
  [DEVELOPMENT_PROJECT_QUERY](db: QueryDb, raw: unknown): ProjectRow {
    const q = raw as { project_id: string; machine_id: string | null };
    const project = (db.get("SELECT id, name FROM projects WHERE id = ?", q.project_id) ?? null) as { id: string; name: string } | null;
    if (project === null) return { project: null, repository_path: null };
    // The primary repository is the project's first one in id order (files.root's rule).
    const repository = (db.get(
      `SELECT r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id
        WHERE pr.project_id = ? AND (? IS NULL OR r.machine_id = ?) ORDER BY r.id LIMIT 1`,
      q.project_id, q.machine_id, q.machine_id,
    ) ?? null) as { primary_path: string } | null;
    return { project, repository_path: repository?.primary_path ?? null };
  },
  [DEVELOPMENT_TICKETS_QUERY](db: QueryDb, raw: unknown): TicketRow[] {
    const q = raw as { project_id: string };
    return db.all("SELECT key, title, summary, status, updated_at FROM tasks WHERE project_id = ? ORDER BY order_key, id", q.project_id) as TicketRow[];
  },
  [DEVELOPMENT_TASK_PROJECTS_QUERY](db: QueryDb, raw: unknown): { id: string; project_id: string }[] {
    const ids = (raw as { task_ids: string[] }).task_ids;
    if (ids.length === 0) return [];
    return db.all(`SELECT id, project_id FROM tasks WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)) as { id: string; project_id: string }[];
  },
  /**
   * The stored prompts the concept record selects from (KAI-110, the maintainer 2026-12-02): each task's
   * first prompt, plus every prompt of the concept-linked tasks, for the project's current tasks.
   * Time order; the text is the row's bytes, never trimmed.
   */
  [DEVELOPMENT_CONCEPT_PROMPTS_QUERY](db: QueryDb, raw: unknown): ConceptPromptRow[] {
    const q = raw as { project_id: string; concept_keys: string[] };
    // Before 0029 (a store migrated part way) there are no former keys to match.
    const aliased = hasAliasTable(db) ? "OR task_id IN (SELECT a.task_id FROM task_key_aliases a WHERE upper(a.key) IN (SELECT value FROM json_each(?)))" : "OR ? IS NULL";
    return db.all(
      `SELECT task_key, provider, received_at, sha256, text, truncated FROM (
         SELECT t.key AS task_key, t.id AS task_id, p.id, p.provider, p.received_at, p.sha256, p.text, p.truncated,
                ROW_NUMBER() OVER (PARTITION BY p.task_id ORDER BY p.received_at, p.id) AS n
           FROM user_prompts p JOIN tasks t ON t.id = p.task_id
          WHERE t.project_id = ?)
        WHERE n = 1 OR upper(task_key) IN (SELECT value FROM json_each(?))
                   ${aliased}
        ORDER BY received_at, id`,
      q.project_id, JSON.stringify(q.concept_keys.map((k) => k.toUpperCase())), JSON.stringify(q.concept_keys.map((k) => k.toUpperCase())),
    ) as ConceptPromptRow[];
  },
  // KAI-156 lane F: a key named by a stored concept link may be a former key of the task.
  [DEVELOPMENT_KEY_ALIASES_QUERY](db: QueryDb, raw: unknown): KeyAliasRow[] {
    const q = raw as { project_id: string };
    if (!hasAliasTable(db)) return [];
    return db.all(
      "SELECT upper(a.key) AS alias, upper(t.key) AS key FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND upper(a.key) <> upper(t.key) ORDER BY a.key",
      q.project_id,
    ) as KeyAliasRow[];
  },
  [DEVELOPMENT_RECEIPT_QUERY](db: QueryDb, raw: unknown): unknown {
    return db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as { command_id: string }).command_id) ?? null;
  },
};
