// Storage handler module for the Files group (draft M17, docs/modules/m17-files.md). It runs inside
// the storage writer and reader workers, so it imports nothing from kairosd.
//
// - `files.root` reads what a FileRoot names: an agent's assigned workspace, a task's key, a
//   project, or a project's primary repository. kairosd turns the rows into a directory.
// - `files.changes` reads what `file.diff` needs besides the root (KAI-328): the task's key, the
//   repository, and, once the worktree is removed, the commits its cleanup recorded.
// - `files.record_result` commits the M4 section 7 receipt of a `file.save` whose effect is
//   already on disk, so a retry with the same command_id replays it. No domain row changes.
// - `files.receipt` reads that receipt back.

/** Pass this in `openStorage`'s `handlerModules`. */
export const FILES_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;
export const FILES_ROOT_QUERY = "files.root";
export const FILES_CHANGES_QUERY = "files.changes";
export const FILES_ALL_ROOTS_QUERY = "files.all_roots";
export const FILES_RECORD_COMMAND = "files.record_result";
export const FILES_RECEIPT_QUERY = "files.receipt";

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

export type AllRootsRow = {
  workspaces: { agent_id: string; immutable_path: string }[];
  tasks: { task_id: string; key: string }[];
  projects: { project_id: string }[];
  repositories: { project_id: string; primary_path: string }[];
};

/** KAI-328: an agent's workspace as `file.diff` compares it. `cleanup` is its latest finished cleanup. */
export type ChangesRow = {
  workspace: { id: string; state: string; machine_id: string; base_oid: string | null };
  task_key: string | null;
  repository: { primary_path: string; integration_ref: string } | null;
  cleanup: { head_oid: string | null; archive_oid: string | null; clean: number | null; integrated_via: string | null; own_commits: string | null } | null;
};

export type RootQuery =
  | { kind: "workspace"; agent_id: string }
  | { kind: "task"; task_id: string }
  | { kind: "project"; project_id: string }
  | { kind: "repository"; project_id: string; machine_id: string | null };

export type RootRow =
  | { kind: "workspace"; agent: boolean; workspace: { id: string; kind: string; immutable_path: string; state: string; machine_id: string; base_oid?: string | null } | null }
  | { kind: "task"; task: { id: string; key: string; project_id: string } | null }
  | { kind: "project"; project: { id: string } | null }
  | { kind: "repository"; project: { id: string } | null; repository: { id: string; primary_path: string; integration_ref?: string } | null };

export const handlers = {
  [FILES_RECORD_COMMAND](_tx: unknown, args: { result: unknown }): unknown {
    return args.result;
  },
};

export const queries = {
  [FILES_ROOT_QUERY](db: QueryDb, raw: unknown): RootRow | null {
    const q = raw as RootQuery;
    if (q.kind === "workspace") {
      const agent = db.get("SELECT id FROM agents WHERE id = ?", q.agent_id) !== undefined;
      const workspace = (db.get(
        "SELECT w.id, w.kind, w.immutable_path, w.state, w.machine_id, w.base_oid FROM workspace_assignments a JOIN workspaces w ON w.id = a.workspace_id WHERE a.agent_id = ?",
        q.agent_id,
      ) ?? null) as Extract<RootRow, { kind: "workspace" }>["workspace"];
      return { kind: "workspace", agent, workspace };
    }
    if (q.kind === "task") {
      const task = (db.get("SELECT id, key, project_id FROM tasks WHERE id = ?", q.task_id) ?? null) as Extract<RootRow, { kind: "task" }>["task"];
      return { kind: "task", task };
    }
    const project = (db.get("SELECT id FROM projects WHERE id = ?", q.project_id) ?? null) as { id: string } | null;
    if (q.kind === "project") return { kind: "project", project };
    if (q.kind === "repository") {
      // The primary repository is the project's first one in id order, the order launch preflight
      // reads. UUIDv7 ids sort by creation, so this is the first repository added on this machine.
      // KAI-182: a Kairos scratch repository (KAI-099) sorts after any real one; it only stood in.
      const repository = (db.get(
        `SELECT r.id, r.primary_path, r.integration_ref FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id
          WHERE pr.project_id = ? AND (? IS NULL OR r.machine_id = ?)
          ORDER BY instr(r.primary_path, '/scratch-workspaces/') > 0, r.id LIMIT 1`,
        q.project_id, q.machine_id, q.machine_id,
      ) ?? null) as { id: string; primary_path: string; integration_ref: string } | null;
      return { kind: "repository", project, repository };
    }
    return null;
  },
  [FILES_CHANGES_QUERY](db: QueryDb, raw: unknown): ChangesRow | null {
    const workspace = db.get(
      `SELECT w.id, w.state, w.machine_id, w.base_oid, w.repository_id, t.key AS task_key FROM workspace_assignments a
        JOIN workspaces w ON w.id = a.workspace_id LEFT JOIN tasks t ON t.id = w.task_id WHERE a.agent_id = ?`,
      (raw as { agent_id: string }).agent_id,
    ) as (ChangesRow["workspace"] & { repository_id: string | null; task_key: string | null }) | undefined;
    if (workspace === undefined) return null;
    const { repository_id, task_key, ...ws } = workspace;
    const repository = (db.get("SELECT primary_path, integration_ref FROM repositories WHERE id = ?", repository_id) ?? null) as ChangesRow["repository"];
    const cleanup = (db.get(
      `SELECT json_extract(outcome_json, '$.head_oid') AS head_oid, json_extract(outcome_json, '$.archive_oid') AS archive_oid,
          json_extract(recovery_payload, '$.clean') AS clean, json_extract(outcome_json, '$.integrated_via') AS integrated_via,
          json_extract(recovery_payload, '$.own_commits') AS own_commits
        FROM operations WHERE resource_id = ? AND kind = 'workspace.cleanup' AND phase = 'applied' ORDER BY finished_at DESC, id DESC LIMIT 1`,
      ws.id,
    ) ?? null) as ChangesRow["cleanup"];
    return { workspace: ws, task_key, repository, cleanup };
  },
  [FILES_ALL_ROOTS_QUERY](db: QueryDb, raw: unknown): AllRootsRow {
    const machineId = (raw as { machine_id?: string | null } | null)?.machine_id ?? null;
    const workspaces = db.all(
      `SELECT a.agent_id, w.immutable_path FROM workspace_assignments a JOIN workspaces w ON w.id = a.workspace_id
        WHERE w.state = 'ready' AND (? IS NULL OR w.machine_id = ?)`,
      machineId, machineId,
    ) as AllRootsRow["workspaces"];
    const tasks = db.all("SELECT id AS task_id, key FROM tasks") as AllRootsRow["tasks"];
    const projects = db.all("SELECT id AS project_id FROM projects") as AllRootsRow["projects"];
    const repositories = db.all(
      `SELECT pr.project_id, r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id
        WHERE (? IS NULL OR r.machine_id = ?)
        ORDER BY instr(r.primary_path, '/scratch-workspaces/') > 0, r.id`,
      machineId, machineId,
    ) as AllRootsRow["repositories"];
    return { workspaces, tasks, projects, repositories };
  },
  [FILES_RECEIPT_QUERY](db: QueryDb, raw: unknown): unknown {
    return db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as { command_id: string }).command_id) ?? null;
  },
};
