// KAI-156 lane F: `project.update`, a project's task prefix after creation (ECC -> ECX).
// One storage transaction under one receipt: the prefix and, with `rekey`, every task key under a
// former prefix renamed. Option A (the maintainer, 2026-12-07): each old key is written to task_key_aliases
// for the same task before its key changes, in the same transaction. Each rename is an M21 rename
// (key_epoch + 1, renamed_from = the old key) inside the writer's `renaming()` context, so the M21
// capture logs it and peers apply it like any other shared change. Every refusal comes before the
// first write. A repeat with the same prefix changes nothing, except that `rekey` renames any task
// still under a former prefix, so a retry finishes the job.
import { refuse } from "./errors.js";
import { getProject, PROJECT_SETUP_MESSAGES } from "./identity.js";
import { isId } from "./ids.js";
import { taskPrefixFor } from "./placement.js";
import { TASK_PREFIX_INPUT } from "./project-rules.js";
import { canonicalKeyColumn, formerPrefixes, nextProjectTaskKey, prefixHolder, taskKeyAliasesExist } from "./task-keys.js";
import type { DomainTx } from "./tx.js";

export interface ProjectRekey { task_id: string; from: string; to: string; revision: number }
export interface ProjectUpdateResult {
  project_id: string;
  name: string;
  task_prefix: string;
  /** The prefix before this command; equal to task_prefix when it was already current. */
  previous_prefix: string | null;
  /** The prefixes this project's keys used before (current keys and aliases), not task_prefix. */
  retired_prefixes: string[];
  revision: number;
  /** The tasks this command renamed, by key order. */
  rekeyed: ProjectRekey[];
  /** The key the project's next new task gets. */
  next_key: string;
}

/** Refused with E_INVALID_ARGUMENT details.code `prefix_keys_taken` when another project's keys sit under the prefix. */
export const PROJECT_UPDATE_MESSAGES = {
  keysTaken: (prefix: string) => `Another project already has task keys that start with ${prefix}-. Choose another prefix.`,
  rekeyCollision: (keys: string[]) => `Renaming would give two tasks the same key: ${keys.join(", ")}. Rename or archive those tasks first.`,
} as const;

const KEY = /^([A-Za-z]{2,5})-(\d{1,9})$/;

/** The writer's M21 rename context when it has one (a task key changes only inside it). */
const renaming = <T>(tx: DomainTx, fn: () => T): T => (tx.sync ? tx.sync.renaming(fn) : fn());

export function updateProject(tx: DomainTx, raw: unknown): ProjectUpdateResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  const args = raw as Record<string, unknown>;
  const projectId = args["project_id"];
  if (!isId(projectId)) return refuse("E_INVALID_ARGUMENT", "project_id must be a UUIDv7", { field: "project_id" });
  const value = args["task_prefix"];
  if (typeof value !== "string" || !TASK_PREFIX_INPUT.test(value)) return refuse("E_INVALID_ARGUMENT", PROJECT_SETUP_MESSAGES.prefix, { field: "task_prefix" });
  if (args["rekey"] !== undefined && typeof args["rekey"] !== "boolean") return refuse("E_INVALID_ARGUMENT", "rekey must be a boolean", { field: "rekey" });
  const rekey = args["rekey"] === true;
  const project = getProject(tx, projectId) ?? refuse("E_NOT_FOUND", "no project with that project_id", { project_id: projectId });
  const prefix = value.toUpperCase();
  const previous = project.task_prefix ?? null;
  const changing = previous !== prefix;

  if (changing) {
    // Any project this host knows (peers' too: `projects` is shared under M21) that uses the prefix
    // now, or whose tasks hold keys or former keys under it.
    const holder = prefixHolder(tx, prefix, projectId);
    if (holder?.via === "prefix") refuse("E_INVALID_ARGUMENT", PROJECT_SETUP_MESSAGES.inUse, { field: "task_prefix", code: "prefix_in_use" });
    if (holder !== null) refuse("E_INVALID_ARGUMENT", PROJECT_UPDATE_MESSAGES.keysTaken(prefix), { field: "task_prefix", code: "prefix_keys_taken", key: holder.key });
  }

  // The prefixes whose keys a rekey renames: every former prefix of this project; for a project
  // made before the wizard (no stored prefix), the one placement derived from its name.
  const former = new Set(formerPrefixes(tx, projectId, prefix));
  if (previous !== null) former.add(previous);
  else former.add(taskPrefixFor(project.name));
  former.delete(prefix);

  type Row = { id: string; key: string; revision: number; key_epoch: number };
  const renames: { row: Row; to: string }[] = [];
  // A rekey needs 0029's alias table (option A); kairosd always runs fully migrated, so this only
  // guards a store migrated part way.
  if (rekey && !taskKeyAliasesExist(tx)) return refuse("E_INVALID_ARGUMENT", "rekey needs migration 0029 (task_key_aliases)", { field: "rekey" });
  if (rekey) {
    // A provisional "KEY~host" key (M21 5.3) waits for its collision to settle; it is not renamed.
    const rows = (tx.all(`SELECT id, key, revision, key_epoch FROM tasks WHERE project_id = ? AND ${canonicalKeyColumn(tx)} IS NULL ORDER BY key`, projectId) as Row[]);
    for (const row of rows) {
      const match = KEY.exec(row.key);
      if (match === null || !former.has(match[1]!.toUpperCase())) continue;
      renames.push({ row, to: `${prefix}-${match[2]!}` });
    }
    // The new keys must be free: not another task's key, and not an alias of a different task.
    const clashes: string[] = [];
    const seen = new Set<string>();
    for (const { row, to } of renames) {
      const upper = to.toUpperCase();
      const taken = tx.get(`SELECT id FROM tasks WHERE (upper(key) = ? OR upper(${canonicalKeyColumn(tx)}) = ?) AND id <> ?`, upper, upper, row.id) as { id: string } | undefined;
      const aliased = tx.get("SELECT task_id FROM task_key_aliases WHERE upper(key) = ? AND task_id <> ?", upper, row.id) as { task_id: string } | undefined;
      if (taken !== undefined || aliased !== undefined || seen.has(upper)) clashes.push(`${row.key} -> ${to}`);
      seen.add(upper);
    }
    if (clashes.length > 0) refuse("E_INVALID_ARGUMENT", PROJECT_UPDATE_MESSAGES.rekeyCollision(clashes), { field: "rekey", code: "rekey_collision", collisions: clashes });
  }

  // ---- writes (no refusal below this line)
  const now = tx.now();
  let revision = project.revision;
  if (changing) {
    revision += 1;
    tx.run("UPDATE projects SET task_prefix = ?, revision = ? WHERE id = ?", prefix, revision, projectId);
    tx.appendEvent("project.updated", { type: "project", id: projectId }, { project_id: projectId, changed: { task_prefix: prefix }, previous_task_prefix: previous, revision });
  }
  const rekeyed: ProjectRekey[] = [];
  for (const { row, to } of renames) {
    // Option A: the old key becomes an alias of this task first (insert-only; a project returning
    // to a former prefix keeps the earlier alias row, which now equals the current key and is inert).
    // M21 (sync-parity): an UPSERT clause, never OR IGNORE, on a captured table.
    tx.run("INSERT INTO task_key_aliases (key, task_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", row.key, row.id, now);
    const next = row.revision + 1;
    renaming(tx, () =>
      tx.run("UPDATE tasks SET key = ?, renamed_from = ?, key_epoch = key_epoch + 1, revision = ?, updated_at = ? WHERE id = ?", to, row.key, next, now, row.id),
    );
    tx.appendEvent("task.updated", { type: "task", id: row.id }, { task_id: row.id, changed: { key: to, renamed_from: row.key }, previous_key: row.key, revision: next, cause: "rekey" });
    rekeyed.push({ task_id: row.id, from: row.key, to, revision: next });
  }
  return {
    project_id: projectId,
    name: project.name,
    task_prefix: prefix,
    previous_prefix: previous,
    retired_prefixes: formerPrefixes(tx, projectId, prefix),
    revision,
    rekeyed,
    next_key: nextProjectTaskKey(tx, projectId, prefix),
  };
}
