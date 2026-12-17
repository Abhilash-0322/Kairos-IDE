// M9 section 7.6's storage handler module (KAI-088 lane C): the journal rows behind the explicit
// remote commands. Every function is synchronous SQL in one transaction; Git and gh run in
// kairosd (workspace/remote.ts) between `remote.open` and `remote.finish` (M5 section 6.3 rule 2).
//
// Handlers (writer):
//   remote.open        command (journaled) or apply: one remote operation, `applying` before Git runs
//   remote.finish      apply: the operation's terminal phase, its receipt when it carries a command, an event
//   repository.configure  command: the per-repository remote branch deletion opt-in (HR1: C)
// Queries (reader):
//   remote.agent       the agent, its task, workspace, repository, and the workspace's open operation
//   remote.repository  one repository row with its opt-in
//   remote.workspace   one workspace's id and task_id (cleanup's remote step)
//   remote.open_operations  remote operations left open by a stopped kairosd (startup recovery)

type Args = Record<string, unknown>;

/** The section 6.5 kinds this module writes (M5 registry; packages/storage OPERATION_KINDS). */
export const REMOTE_KINDS = ["workspace.fetch", "workspace.push", "workspace.pr_create", "workspace.remote_delete"] as const;
export type RemoteKind = (typeof REMOTE_KINDS)[number];

interface RemoteTx {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
  run(sql: string, ...params: unknown[]): unknown;
  now(): number;
  appendEvent(type: string, aggregate: { type: string; id: string }, payload: unknown, options?: { operation_id?: string }): number;
  openOperation(kind: string, resource_id: string, payload: unknown, options?: { parent_id?: string; task_id?: string; command_id?: string }): string;
  advanceOperation(id: string, phase: string, options?: { step?: string; payload_patch?: Record<string, unknown>; outcome?: unknown }): void;
  finishCommand(operation_id: string, result: unknown): void;
}

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

/** A refusal with a KSP code; the storage worker keeps `code` and `details` across the boundary (M5 section 5.3). */
export class RemoteRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RemoteRefusal";
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new RemoteRefusal(code, message, details);
};

const OPEN = ["intended", "applying", "compensating", "review"];

/** Whether the pending repositories-remote-branch-delete migration has run (M5: pending SQL is numbered at merge). */
function hasOptInColumn(db: Pick<QueryDb, "get">): boolean {
  return db.get("SELECT 1 FROM pragma_table_info('repositories') WHERE name = 'remote_branch_delete'") !== undefined;
}

function repositoryView(db: Pick<QueryDb, "get">, id: string): Record<string, unknown> | null {
  const column = hasOptInColumn(db) ? "remote_branch_delete" : "0 AS remote_branch_delete";
  return (db.get(`SELECT id, machine_id, common_dir, primary_path, integration_ref, ${column} FROM repositories WHERE id = ?`, id) as Record<string, unknown> | undefined) ?? null;
}

function remoteOpen(tx: RemoteTx, raw: unknown): { operation_id: string } {
  const args = raw as Args;
  const kind = args["kind"];
  if (typeof kind !== "string" || !(REMOTE_KINDS as readonly string[]).includes(kind)) return refuse("E_INVALID_ARGUMENT", "unknown remote operation kind");
  const resource = args["resource_id"];
  if (typeof resource !== "string") return refuse("E_INVALID_ARGUMENT", "resource_id is required");
  const options: { task_id?: string; command_id?: string } = {};
  if (typeof args["task_id"] === "string") options.task_id = args["task_id"];
  if (typeof args["command_id"] === "string") options.command_id = args["command_id"];
  const id = tx.openOperation(kind, resource, args["payload"] ?? {}, options);
  tx.advanceOperation(id, "applying", { step: kind.slice("workspace.".length) });
  return { operation_id: id };
}

function remoteFinish(tx: RemoteTx, raw: unknown): { already?: string } {
  const args = raw as Args;
  const op = tx.get("SELECT id, kind, phase, resource_id, command_id FROM operations WHERE id = ?", args["operation_id"]) as
    | { id: string; kind: string; phase: string; resource_id: string; command_id: string | null }
    | undefined;
  if (op === undefined) return refuse("E_NOT_FOUND", "no such operation");
  if (!(REMOTE_KINDS as readonly string[]).includes(op.kind)) return refuse("E_INVALID_ARGUMENT", `${op.kind} is not a remote operation`);
  if (!OPEN.includes(op.phase)) return { already: op.phase };
  const phase = args["phase"] === "applied" ? "applied" : "failed";
  tx.advanceOperation(op.id, phase, { outcome: args["outcome"] ?? null });
  if (op.command_id !== null) tx.finishCommand(op.id, args["result"] ?? null);
  const event = args["event"] as { type: string; aggregate: { type: string; id: string }; payload: unknown } | undefined;
  if (phase === "applied" && event !== undefined) tx.appendEvent(event.type, event.aggregate, event.payload, { operation_id: op.id });
  return {};
}

function repositoryConfigure(tx: RemoteTx, raw: unknown): { repository_id: string; remote_branch_delete: boolean } {
  const args = raw as Args;
  const id = args["repository_id"];
  const enabled = args["remote_branch_delete"];
  if (typeof id !== "string" || typeof enabled !== "boolean") return refuse("E_INVALID_ARGUMENT", "repository_id and remote_branch_delete are required");
  if (!hasOptInColumn(tx)) return refuse("E_NOT_READY", "this database lacks the remote_branch_delete column; the pending migration has not run");
  if (tx.get("SELECT 1 FROM repositories WHERE id = ?", id) === undefined) return refuse("E_NOT_FOUND", "no repository with that repository_id", { repository_id: id });
  tx.run("UPDATE repositories SET remote_branch_delete = ? WHERE id = ?", enabled ? 1 : 0, id);
  tx.appendEvent("repository.configured", { type: "repository", id }, { repository_id: id, remote_branch_delete: enabled });
  return { repository_id: id, remote_branch_delete: enabled };
}

export const handlers: Record<string, (tx: RemoteTx, args: unknown) => unknown> = {
  "remote.open": remoteOpen,
  "remote.finish": remoteFinish,
  "repository.configure": repositoryConfigure,
};

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  "remote.agent": (db, raw) => {
    const agentId = (raw as Args)["agent_id"];
    const agent = db.get("SELECT id, task_id, provider, title FROM agents WHERE id = ?", agentId) as { id: string; task_id: string; provider: string; title: string | null } | undefined;
    if (agent === undefined) return null;
    const task = db.get("SELECT id, project_id, key, title, status FROM tasks WHERE id = ?", agent.task_id) ?? null;
    const assignment = db.get("SELECT workspace_id FROM workspace_assignments WHERE agent_id = ?", agent.id) as { workspace_id: string } | undefined;
    const workspace = assignment === undefined ? null : ((db.get("SELECT * FROM workspaces WHERE id = ?", assignment.workspace_id) as Record<string, unknown> | undefined) ?? null);
    const repository = workspace === null ? null : repositoryView(db, String(workspace["repository_id"]));
    const open = workspace === null ? null : (db.get("SELECT id, kind, phase FROM operations WHERE resource_id = ? AND phase IN ('intended','applying','compensating','review')", workspace["id"]) ?? null);
    return { agent, task, workspace, repository, open_operation: open };
  },
  "remote.repository": (db, raw) => repositoryView(db, String((raw as Args)["repository_id"])),
  "remote.workspace": (db, raw) => db.get("SELECT id, task_id FROM workspaces WHERE id = ?", String((raw as Args)["workspace_id"])) ?? null,
  "remote.open_operations": (db) =>
    db.all(`SELECT id, kind, command_id FROM operations WHERE kind IN (${REMOTE_KINDS.map(() => "?").join(",")}) AND phase IN ('intended','applying','compensating') ORDER BY created_at, id`, ...REMOTE_KINDS),
};
