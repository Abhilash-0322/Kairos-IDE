// Reader-worker query for agent.report kind "completion" (./completion.ts). It runs inside storage's
// reader worker, so it imports nothing from kairosd. It names the two containment roots of M8
// section 9: the session's workspace path and its task's key (the M6 folder `tasks/<key>/`).
export const COMPLETION_QUERY_MODULE = new URL("./completion-queries.js", import.meta.url).href;

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
}

export const queries = {
  "completion.roots": (db: QueryDb, raw: unknown): unknown =>
    db.get(
      `SELECT s.workspace_id AS workspace_id, w.immutable_path AS workspace, s.task_id AS task_id, t.key AS task_key,
              t.project_id AS project_id, s.agent_id AS agent_id
         FROM sessions s JOIN workspaces w ON w.id = s.workspace_id JOIN tasks t ON t.id = s.task_id
        WHERE s.id = ?`,
      (raw as { session_id: string }).session_id,
    ) ?? null,
};
