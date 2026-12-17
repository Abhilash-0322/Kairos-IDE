// Storage handler module for the M7 library (docs/modules/m7-library.md section 4). Resources belong
// to a project and optionally one of its modules; a task is provenance only (migration 0018). It runs inside
// the storage writer and reader workers, so it imports nothing but types. kairosd writes the blob
// first (section 3) and only then sends `library.commit_artifact`, whose transaction also commits
// the command receipt.

/** Pass this in `openStorage`'s `handlerModules`. */
export const LIBRARY_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;

export const LIBRARY_COMMANDS = Object.freeze({
  commitArtifact: "library.commit_artifact",
  addLink: "library.add_link",
  removeLink: "library.remove_link",
  recordExport: "library.record_export",
  deleteItem: "library.delete_item",
});

export const LIBRARY_QUERIES = Object.freeze({
  task: "library.task",
  project: "library.project",
  artifacts: "library.artifacts",
  artifact: "library.artifact",
  links: "library.links",
  head: "library.head",
  /** KAI-156: how many artifact rows name a blob hash. */
  hashUses: "library.hash_uses",
});

export const ARTIFACT_KINDS = ["document", "evidence", "prototype", "report", "other"] as const;
export const RETENTION_CLASSES = ["pinned", "task", "cache"] as const;
export const DOC_ROLES = ["guide", "architecture", "reference", "plan", "decision"] as const;
export const PRODUCER_KINDS = ["agent", "user", "system"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export type RetentionClass = (typeof RETENTION_CLASSES)[number];

/** Section 4: a development-process module ID as the library stores it (`m7`); migration 0018's CHECK. */
export const MODULE_ID = /^[a-z0-9_.-]{1,32}$/;
/** The stored form of a module ID (development.json may carry `M7`), or null when it cannot be one. */
export function normalizeModuleId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  return MODULE_ID.test(lowered) ? lowered : null;
}

/** Section 4.1 default retention by kind. */
export function defaultRetention(kind: ArtifactKind): RetentionClass {
  return kind === "document" || kind === "report" ? "pinned" : "task";
}

export type ArtifactRow = {
  id: string;
  /** The owner (migration 0018): resources outlive tasks. */
  project_id: string;
  /** NULL for a project-wide resource, else the module it serves. */
  module_id: string | null;
  /** Provenance only: the task that committed it. */
  origin_task_id: string | null;
  workspace_id: string | null;
  kind: ArtifactKind;
  relative_path: string;
  hash: string;
  size: number;
  media_type: string;
  retention_class: RetentionClass;
  redaction: "clean" | "redacted";
  producer_kind: "agent" | "user" | "system";
  producer_id: string | null;
  label: string | null;
  doc_role: string | null;
  supersedes: string | null;
  created_at: number;
};
export type ArtifactView = Omit<ArtifactRow, "created_at"> & { created_at: string; head: boolean };

export type LinkRow = {
  id: string;
  project_id: string;
  module_id: string | null;
  origin_task_id: string | null;
  target_kind: "url" | "file";
  target: string;
  label: string;
  link_type: string;
  position: number;
  producer_kind: "agent" | "user" | "system";
  producer_id: string | null;
  created_at: number;
  removed_at: number | null;
};
export type LinkView = Omit<LinkRow, "created_at" | "removed_at"> & { created_at: string; removed_at: string | null };

export type TaskBrief = { task_id: string; key: string; title: string; status: string; project_id: string };
export type ProjectBrief = { project_id: string; name: string; repository_path: string | null };

/**
 * Which resources a read covers (section 4.3). `module_id` undefined means every module, null
 * project-wide only. `modules` (a task's view) means project-wide, those modules, and anything
 * `origin_task_id` committed.
 */
export type LibraryScope = { project_id: string; module_id?: string | null; modules?: string[]; origin_task_id?: string };

interface Db {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}
interface Tx extends Db {
  run(sql: string, ...params: unknown[]): unknown;
  now(): number;
}

/** A domain refusal; storage carries `code` and `details` to kairosd's mapper unchanged. */
class LibraryRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new LibraryRefusal(code, message, details);
};

const iso = (ms: number) => new Date(ms).toISOString();

const HEAD_SQL = "NOT EXISTS (SELECT 1 FROM artifacts n WHERE n.supersedes = a.id)";

export function artifactView(row: ArtifactRow & { head?: number | boolean }): ArtifactView {
  const { created_at, head, ...rest } = row;
  return { ...rest, created_at: iso(created_at), head: head === undefined ? true : Boolean(head) };
}

export function linkView(row: LinkRow): LinkView {
  const { created_at, removed_at, ...rest } = row;
  return { ...rest, created_at: iso(created_at), removed_at: removed_at === null ? null : iso(removed_at) };
}

function taskBrief(db: Db, taskId: unknown): TaskBrief | null {
  if (typeof taskId !== "string") return null;
  return (db.get("SELECT id AS task_id, key, title, status, project_id FROM tasks WHERE id = ?", taskId) as TaskBrief | undefined) ?? null;
}

function projectBrief(db: Db, projectId: unknown): ProjectBrief | null {
  if (typeof projectId !== "string") return null;
  const row = db.get("SELECT id AS project_id, name FROM projects WHERE id = ?", projectId) as { project_id: string; name: string } | undefined;
  if (row === undefined) return null;
  const repo = db.get(
    "SELECT r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ? ORDER BY r.created_at, r.id LIMIT 1",
    projectId,
  ) as { primary_path: string } | undefined;
  return { ...row, repository_path: repo?.primary_path ?? null };
}

function head(db: Db, projectId: string, moduleId: string | null, relativePath: string): ArtifactRow | null {
  return (db.get(`SELECT a.* FROM artifacts a WHERE a.project_id = ? AND a.module_id IS ? AND a.relative_path = ? AND ${HEAD_SQL}`, projectId, moduleId, relativePath) as ArtifactRow | undefined) ?? null;
}

/** The WHERE terms for a scope over alias `t` (artifacts `a`, links `l`). */
function scopeWhere(t: string, scope: LibraryScope): { where: string[]; params: unknown[] } {
  const where = [`${t}.project_id = ?`];
  const params: unknown[] = [scope.project_id];
  if (Array.isArray(scope.modules)) {
    const terms = [`${t}.module_id IS NULL`];
    if (scope.modules.length > 0) {
      terms.push(`${t}.module_id IN (${scope.modules.map(() => "?").join(", ")})`);
      params.push(...scope.modules);
    }
    if (typeof scope.origin_task_id === "string") {
      // Artifacts: every version of a name the task committed to, so a view keeps whole chains.
      terms.push(t === "a"
        ? "EXISTS (SELECT 1 FROM artifacts o WHERE o.project_id = a.project_id AND o.module_id IS a.module_id AND o.relative_path = a.relative_path AND o.origin_task_id = ?)"
        : `${t}.origin_task_id = ?`);
      params.push(scope.origin_task_id);
    }
    where.push(`(${terms.join(" OR ")})`);
  } else if (scope.module_id !== undefined) {
    where.push(`${t}.module_id IS ?`);
    params.push(scope.module_id);
  }
  return { where, params };
}

export type CommitArgs = Omit<ArtifactRow, "supersedes" | "created_at">;
export type CommitResult = { artifact: ArtifactView; deduplicated: boolean };
export type AddLinkArgs = Omit<LinkRow, "position" | "created_at" | "removed_at">;
/**
 * KAI-156: what `library.delete_item` removed. An artifact item is its whole name (every version
 * of the project, module and relative path, so no older version resurfaces as the head);
 * `orphaned_hashes` are the blobs no artifact row names any more, for kairosd to remove from the
 * blob store after the commit. `revision` is the item's revision: an artifact's version count
 * less one (its first commit is 0), and 0 for a link.
 */
export type DeleteResult =
  | { item: "artifact"; id: string; revision: number; artifact: ArtifactView; versions: number; orphaned_hashes: string[] }
  | { item: "link"; id: string; revision: number; link: LinkView };

/** The owner checks every write repeats inside its transaction: the project, and an origin task of that project. */
function checkOwner(tx: Tx, args: { project_id: string; origin_task_id: string | null }): void {
  if (projectBrief(tx, args.project_id) === null) refuse("E_NOT_FOUND", "no project with that project_id", { project_id: args.project_id });
  if (args.origin_task_id !== null) {
    const origin = taskBrief(tx, args.origin_task_id) ?? refuse("E_NOT_FOUND", "no task with that task_id", { task_id: args.origin_task_id });
    if (origin.project_id !== args.project_id) refuse("E_INVALID_ARGUMENT", "the task belongs to another project", { task_id: args.origin_task_id, project_id: args.project_id });
  }
}

export const handlers = {
  /** Section 4.1 dedup: an equal head returns itself; otherwise the new row supersedes the head. */
  [LIBRARY_COMMANDS.commitArtifact](tx: Tx, raw: unknown): CommitResult {
    const args = raw as CommitArgs;
    checkOwner(tx, args);
    if (args.workspace_id !== null && tx.get("SELECT 1 FROM workspaces WHERE id = ?", args.workspace_id) === undefined) {
      refuse("E_NOT_FOUND", "no workspace with that workspace_id", { workspace_id: args.workspace_id });
    }
    const prior = head(tx, args.project_id, args.module_id, args.relative_path);
    if (prior !== null && prior.hash === args.hash) return { artifact: artifactView(prior), deduplicated: true };
    const createdAt = tx.now();
    tx.run(
      `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class,
                              redaction, producer_kind, producer_id, label, doc_role, supersedes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args.id, args.project_id, args.module_id, args.origin_task_id, args.workspace_id, args.kind, args.relative_path, args.hash, args.size,
      args.media_type, args.retention_class, args.redaction, args.producer_kind, args.producer_id, args.label, args.doc_role,
      prior?.id ?? null, createdAt,
    );
    return { artifact: artifactView({ ...args, supersedes: prior?.id ?? null, created_at: createdAt }), deduplicated: false };
  },

  /** Positions run per project, in recorded order. */
  [LIBRARY_COMMANDS.addLink](tx: Tx, raw: unknown): { link: LinkView } {
    const args = raw as AddLinkArgs;
    checkOwner(tx, args);
    const last = tx.get("SELECT MAX(position) AS position FROM library_links WHERE project_id = ?", args.project_id) as { position: number | null };
    const row: LinkRow = { ...args, position: (last.position ?? 0) + 1, created_at: tx.now(), removed_at: null };
    tx.run(
      `INSERT INTO library_links (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position, producer_kind, producer_id, created_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      row.id, row.project_id, row.module_id, row.origin_task_id, row.target_kind, row.target, row.label, row.link_type, row.position,
      row.producer_kind, row.producer_id, row.created_at,
    );
    return { link: linkView(row) };
  },

  /** Keeps the row (section 4.2); a second unlink is a no-op that returns the removed row. */
  [LIBRARY_COMMANDS.removeLink](tx: Tx, raw: unknown): { link: LinkView } {
    const { link_id: linkId } = raw as { link_id: string };
    const row = (tx.get("SELECT * FROM library_links WHERE id = ?", linkId) as LinkRow | undefined) ?? refuse("E_NOT_FOUND", "no link with that link_id", { link_id: linkId });
    if (row.removed_at === null) {
      row.removed_at = tx.now();
      tx.run("UPDATE library_links SET removed_at = ? WHERE id = ?", row.removed_at, row.id);
    }
    return { link: linkView(row) };
  },

  /**
   * KAI-156: deletes one library item by id: an artifact id removes every version of its name,
   * a link id removes the link row (an unlinked one too). `expected_revision`, when given, must be
   * the item's revision (DeleteResult) or nothing changes. An unknown id is E_NOT_FOUND, so a
   * second delete with a new command_id answers not found; the same command_id replays its receipt.
   */
  [LIBRARY_COMMANDS.deleteItem](tx: Tx, raw: unknown): DeleteResult {
    const { id, expected_revision: expected } = raw as { id: string; expected_revision?: number | null };
    const check = (revision: number) => {
      if (typeof expected === "number" && expected !== revision) refuse("E_REVISION_CONFLICT", `the library item is at revision ${revision}, not ${expected}`, { id, revision });
    };
    const named = tx.get("SELECT * FROM artifacts WHERE id = ?", id) as ArtifactRow | undefined;
    if (named !== undefined) {
      const versions = tx.all("SELECT * FROM artifacts WHERE project_id = ? AND module_id IS ? AND relative_path = ?", named.project_id, named.module_id, named.relative_path) as ArtifactRow[];
      check(versions.length - 1);
      const top = head(tx, named.project_id, named.module_id, named.relative_path) ?? named;
      // Newest first: a version is deleted only after the one that supersedes it (ON DELETE RESTRICT).
      let left = versions;
      while (left.length > 0) {
        const referenced = new Set(left.map((v) => v.supersedes).filter((s): s is string => s !== null));
        const tops = left.filter((v) => !referenced.has(v.id));
        if (tops.length === 0) throw new Error("library versions form a cycle");
        for (const v of tops) tx.run("DELETE FROM artifacts WHERE id = ?", v.id);
        left = left.filter((v) => referenced.has(v.id));
      }
      const hashes = [...new Set(versions.map((v) => v.hash))];
      const orphaned = hashes.filter((hash) => tx.get("SELECT 1 FROM artifacts WHERE hash = ? LIMIT 1", hash) === undefined);
      return { item: "artifact", id, revision: versions.length - 1, artifact: artifactView({ ...top, head: true }), versions: versions.length, orphaned_hashes: orphaned };
    }
    const link = tx.get("SELECT * FROM library_links WHERE id = ?", id) as LinkRow | undefined;
    if (link !== undefined) {
      check(0);
      tx.run("DELETE FROM library_links WHERE id = ?", id);
      return { item: "link", id, revision: 0, link: linkView(link) };
    }
    return refuse("E_NOT_FOUND", "no library item with that id", { id });
  },

  /** Commits an export's receipt; the bundle itself is already on disk. No domain row changes. */
  [LIBRARY_COMMANDS.recordExport](_tx: Tx, raw: unknown): unknown {
    return (raw as { result: unknown }).result;
  },
};

export const queries = {
  [LIBRARY_QUERIES.task](db: Db, raw: unknown): TaskBrief | null {
    return taskBrief(db, (raw as { task_id?: unknown } | undefined)?.task_id);
  },
  [LIBRARY_QUERIES.project](db: Db, raw: unknown): ProjectBrief | null {
    return projectBrief(db, (raw as { project_id?: unknown } | undefined)?.project_id);
  },
  [LIBRARY_QUERIES.hashUses](db: Db, raw: unknown): number {
    return (db.get("SELECT count(*) AS n FROM artifacts WHERE hash = ?", (raw as { hash: string }).hash) as { n: number }).n;
  },
  [LIBRARY_QUERIES.head](db: Db, raw: unknown): ArtifactView | null {
    const p = raw as { project_id: string; module_id?: string | null; relative_path: string };
    const row = head(db, p.project_id, p.module_id ?? null, p.relative_path);
    return row === null ? null : artifactView(row);
  },
  /** Newest first. `history` includes superseded versions; `kind` filters. */
  [LIBRARY_QUERIES.artifacts](db: Db, raw: unknown): ArtifactView[] {
    const p = (raw ?? {}) as LibraryScope & { kind?: unknown; history?: unknown; oldest_first?: unknown };
    const { where, params } = scopeWhere("a", p);
    if (typeof p.kind === "string") {
      where.push("a.kind = ?");
      params.push(p.kind);
    }
    if (p.history !== true) where.push(HEAD_SQL);
    const order = p.oldest_first === true ? "a.created_at, a.id" : "a.created_at DESC, a.id DESC";
    const rows = db.all(`SELECT a.*, ${HEAD_SQL} AS head FROM artifacts a WHERE ${where.join(" AND ")} ORDER BY ${order}`, ...params) as (ArtifactRow & { head: number })[];
    return rows.map(artifactView);
  },
  [LIBRARY_QUERIES.artifact](db: Db, raw: unknown): ArtifactView | null {
    const id = (raw as { artifact_id?: unknown } | undefined)?.artifact_id;
    const row = db.get(`SELECT a.*, ${HEAD_SQL} AS head FROM artifacts a WHERE a.id = ?`, id) as (ArtifactRow & { head: number }) | undefined;
    return row === undefined ? null : artifactView(row);
  },
  /** Recorded order. `removed` includes unlinked rows. */
  [LIBRARY_QUERIES.links](db: Db, raw: unknown): LinkView[] {
    const p = (raw ?? {}) as LibraryScope & { removed?: unknown; link_id?: unknown };
    if (typeof p.link_id === "string") return (db.all("SELECT * FROM library_links WHERE id = ?", p.link_id) as LinkRow[]).map(linkView);
    const { where, params } = scopeWhere("l", p);
    if (p.removed !== true) where.push("l.removed_at IS NULL");
    const rows = db.all(`SELECT l.* FROM library_links l WHERE ${where.join(" AND ")} ORDER BY l.position`, ...params) as LinkRow[];
    return rows.map(linkView);
  },
};
