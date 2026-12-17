// KAI-156 lane F: task keys that outlive a prefix change (migration 0029 task_key_aliases). Every
// lookup by key goes through `taskRowByKey`, so a former key (ECC-005 after ECC became ECX) names the
// same task; a current key always wins over an alias. Minting goes through `nextProjectTaskKey`, so
// numbering continues across prefixes (ECX-029 after ECC-028) and never reuses a number.
// No imports from identity.ts or placement.ts: both import this file.
import type { DomainQueryDb } from "./tx.js";

type Db = Pick<DomainQueryDb, "get" | "all">;

// The domain also runs on stores migrated only part way (tests that seed an older schema, then
// migrate): task_key_aliases arrives with 0029 and tasks.canonical_key with 0024 (M21). Each check is
// cached per connection object; a schema only grows, so a cached "present" never goes stale, and an
// "absent" is re-checked (a store migrated later on the same object then sees the new column).
const present = new WeakMap<object, Set<string>>();
function schemaHas(db: Pick<DomainQueryDb, "get">, what: "aliases" | "canonical"): boolean {
  const seen = present.get(db);
  if (seen?.has(what)) return true;
  const found = what === "aliases"
    ? db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined
    : db.get("SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'canonical_key'") !== undefined;
  if (found) present.set(db, new Set([...(seen ?? []), what]));
  return found;
}
const hasAliases = (db: Pick<DomainQueryDb, "get">): boolean => schemaHas(db, "aliases");
/** Whether migration 0029's `task_key_aliases` exists on this store. */
export const taskKeyAliasesExist = hasAliases;
/** `tasks.canonical_key` (0024), or NULL on an older schema; safe inside any SELECT over `tasks`. */
export function canonicalKeyColumn(db: Pick<DomainQueryDb, "get">, alias = ""): string {
  return schemaHas(db, "canonical") ? `${alias === "" ? "" : `${alias}.`}canonical_key` : "NULL";
}

/** The task row a key names: its current key first, else a former key (alias). Case-insensitive. */
export function taskRowByKey<T = Record<string, unknown>>(db: Db, key: string): (T & { matched_alias: boolean }) | undefined {
  const row = db.get("SELECT * FROM tasks WHERE upper(key) = upper(?)", key) as T | undefined;
  if (row !== undefined) return { ...row, matched_alias: false };
  if (!hasAliases(db)) return undefined;
  const alias = db.get("SELECT t.* FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE upper(a.key) = upper(?)", key) as T | undefined;
  return alias === undefined ? undefined : { ...alias, matched_alias: true };
}

/** Task rows named by any of `keys` (uppercase), current or former, each task once. */
export function taskRowsByKeys<T extends { id: string }>(db: Db, keys: readonly string[], where = "", ...params: unknown[]): T[] {
  if (keys.length === 0) return [];
  const marks = keys.map(() => "?").join(", ");
  const extra = where === "" ? "" : ` AND ${where}`;
  const aliased = hasAliases(db) ? ` OR t.id IN (SELECT a.task_id FROM task_key_aliases a WHERE upper(a.key) IN (${marks}))` : "";
  return db.all(`SELECT t.* FROM tasks t WHERE (upper(t.key) IN (${marks})${aliased})${extra}`, ...keys, ...(aliased === "" ? [] : keys), ...params) as T[];
}

/** Every former key of each task in `taskIds`: task_id -> aliases (stored spelling). */
export function aliasesOf(db: Db, taskIds?: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!hasAliases(db)) return out;
  const rows = (taskIds === undefined
    ? db.all("SELECT key, task_id FROM task_key_aliases ORDER BY key")
    : taskIds.length === 0 ? [] : db.all(`SELECT key, task_id FROM task_key_aliases WHERE task_id IN (${taskIds.map(() => "?").join(", ")}) ORDER BY key`, ...taskIds)) as { key: string; task_id: string }[];
  for (const r of rows) out.set(r.task_id, [...(out.get(r.task_id) ?? []), r.key]);
  return out;
}

/** True when `key` is a task's current or former key (any task), ignoring case. */
export function keyInUse(db: Db, key: string): boolean {
  const canonical = canonicalKeyColumn(db);
  return db.get(`SELECT 1 FROM tasks WHERE upper(key) = upper(?) OR upper(${canonical}) = upper(?)`, key, key) !== undefined
    || (hasAliases(db) && db.get("SELECT 1 FROM task_key_aliases WHERE upper(key) = upper(?)", key) !== undefined);
}

const KEY = /^([A-Z]{2,5})-(\d{1,9})(?:~.*)?$/;

/** Every key a project's tasks hold or held: current, canonical (M21 5.3) and former. */
function projectKeys(db: Db, projectId: string): string[] {
  const rows = db.all(`SELECT key, ${canonicalKeyColumn(db)} AS canonical_key FROM tasks WHERE project_id = ?`, projectId) as { key: string; canonical_key: string | null }[];
  const keys = rows.flatMap((r) => (r.canonical_key === null ? [r.key] : [r.key, r.canonical_key]));
  if (hasAliases(db)) keys.push(...(db.all("SELECT a.key FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?", projectId) as { key: string }[]).map((r) => r.key));
  return keys;
}

/** The prefixes a project's keys used before `current`: from its tasks' keys and aliases. */
export function formerPrefixes(db: Db, projectId: string, current: string | null): string[] {
  const out = new Set<string>();
  for (const key of projectKeys(db, projectId)) {
    const m = KEY.exec(key.toUpperCase());
    if (m !== null && m[1] !== current) out.add(m[1]!);
  }
  return [...out].sort();
}

/**
 * The next `<PREFIX>-NNN` for a project. Counts the numbers of the project's own keys under its
 * current and former prefixes (current, canonical and alias), and every key anywhere under
 * `prefix`, so a new key never equals another task's key or alias and never reuses a number.
 */
export function nextProjectTaskKey(db: Db, projectId: string, prefix: string): string {
  const own = new Set([prefix, ...formerPrefixes(db, projectId, prefix)]);
  let last = 0;
  const see = (keys: readonly string[], prefixes: ReadonlySet<string>) => {
    for (const key of keys) {
      const m = KEY.exec(key.toUpperCase());
      if (m !== null && prefixes.has(m[1]!)) last = Math.max(last, Number.parseInt(m[2]!, 10));
    }
  };
  see(projectKeys(db, projectId), own);
  const like = `${prefix}-%`;
  const just = new Set([prefix]);
  const canonical = canonicalKeyColumn(db);
  see((db.all(`SELECT key, ${canonical} AS canonical_key FROM tasks WHERE upper(key) LIKE ? OR upper(${canonical}) LIKE ?`, like, like) as { key: string; canonical_key: string | null }[]).flatMap((r) => [r.key, r.canonical_key ?? ""]), just);
  if (hasAliases(db)) see((db.all("SELECT key FROM task_key_aliases WHERE upper(key) LIKE ?", like) as { key: string }[]).map((r) => r.key), just);
  return `${prefix}-${String(last + 1).padStart(3, "0")}`;
}

/**
 * The project other than `projectId` that holds `prefix`, or null. A project holds a prefix when it
 * is its current one (any project this host knows, peers' included: `projects` is a shared M21
 * table), or when one of its tasks has a current, canonical or former key under it (a prefix it
 * used before stays reserved, so its old keys stay unambiguous).
 */
export function prefixHolder(db: Pick<DomainQueryDb, "get">, prefix: string, projectId: string | null): { project_id: string; via: "prefix" | "keys"; key?: string } | null {
  const current = db.get("SELECT id FROM projects WHERE upper(task_prefix) = upper(?) AND id IS NOT ?", prefix, projectId) as { id: string } | undefined;
  if (current !== undefined) return { project_id: current.id, via: "prefix" };
  const like = `${prefix.toUpperCase()}-%`;
  const canonical = canonicalKeyColumn(db);
  const task = db.get(`SELECT project_id, coalesce(${canonical}, key) AS key FROM tasks WHERE (upper(key) LIKE ? OR upper(${canonical}) LIKE ?) AND project_id IS NOT ? LIMIT 1`, like, like, projectId) as { project_id: string; key: string } | undefined;
  if (task !== undefined) return { project_id: task.project_id, via: "keys", key: task.key };
  const alias = hasAliases(db)
    ? db.get("SELECT t.project_id, a.key FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE upper(a.key) LIKE ? AND t.project_id IS NOT ? LIMIT 1", like, projectId) as { project_id: string; key: string } | undefined
    : undefined;
  return alias === undefined ? null : { project_id: alias.project_id, via: "keys", key: alias.key };
}

/** True when another project holds `prefix` (see `prefixHolder`). */
export function prefixTakenElsewhere(db: Pick<DomainQueryDb, "get">, prefix: string, projectId: string | null): boolean {
  return prefixHolder(db, prefix, projectId) !== null;
}
