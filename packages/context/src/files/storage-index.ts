// The storage-backed path-and-hash index (M6 section 8, migration 0002-context-files). Two parts:
// `handlers` and `queries` run inside KAI-032's writer and reader workers (register this module's
// built file in `handlerModules`), and `StorageFileIndex` is the client that calls them. The client
// takes any object shaped like `Storage`, so this package needs no dependency on `packages/storage`.

import type { FileIndex, ScopeFacts } from "./file-index.js";
import { ID_PATTERN } from "./layout.js";
import type { IndexRow } from "./reconcile.js";

/** Pass this in `openStorage`'s `handlerModules` so both workers load the index's handler and query. */
export const CONTEXT_HANDLER_MODULE = new URL("./storage-index.js", import.meta.url).href;
export const UPSERT_COMMAND = "context_files.upsert";
export const LIST_QUERY = "context_files.list";
/** P4 `project` stage: records who placed a fact line the last rescan indexed as authored. */
export const ATTRIBUTE_COMMAND = "scoped_data.attribute";
export const FACTS_QUERY = "scoped_data.file";
export const SCOPED_DATA_QUERY = "scoped_data.list";

interface RunTx {
  run(sql: string, ...params: unknown[]): unknown;
  get?(sql: string, ...params: unknown[]): unknown;
  all?(sql: string, ...params: unknown[]): unknown[];
  now?(): number;
}

export type FactSource = "authored" | "agent_event" | "explicit_place" | "prompt_capture";

/** One `scoped_data` row (migration 0014-scoped-data). */
export interface ScopedFactRow {
  path: string;
  ordinal: number;
  scope: ScopeFacts["scope"];
  targetId: string;
  /** The project or task the scope folder resolved to, when one exists. */
  projectId: string | null;
  taskId: string | null;
  fact: string;
  source: FactSource;
  placerId: string | null;
  placedAt: number | null;
  byteCost: number;
  firstSeenAt: number;
}

export interface AttributeArgs {
  path: string;
  fact: string;
  source: Exclude<FactSource, "authored">;
  placerId: string;
  placedAt: number;
}

interface FactDbRow {
  path: string;
  ordinal: number;
  scope: ScopeFacts["scope"];
  target_id: string;
  project_id: string | null;
  task_id: string | null;
  fact: string;
  source: FactSource;
  placer_id: string | null;
  placed_at: number | null;
  byte_cost: number;
  first_seen_at: number;
}

const toFact = (row: FactDbRow): ScopedFactRow => ({
  path: row.path,
  ordinal: row.ordinal,
  scope: row.scope,
  targetId: row.target_id,
  projectId: row.project_id,
  taskId: row.task_id,
  fact: row.fact,
  source: row.source,
  placerId: row.placer_id,
  placedAt: row.placed_at,
  byteCost: row.byte_cost,
  firstSeenAt: row.first_seen_at,
});

/** The stored line's UTF-8 size: "- ", the fact, and LF (M6 section 3 "stored line"). */
export const factByteCost = (fact: string): number => Buffer.byteLength(`- ${fact}\n`, "utf8");

/** A file's facts can be indexed only under a target the table accepts (M6 section 3 target rules). */
export function indexableScopeFile(file: ScopeFacts): boolean {
  return file.scope === "user" ? file.targetId === "user" : file.targetId !== "user" && ID_PATTERN.test(file.targetId);
}

const TASK_ID_BY_KEY = `SELECT id FROM tasks WHERE upper(key) = upper(?)
  UNION ALL SELECT t.id FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id WHERE upper(a.key) = upper(?) LIMIT 1`;
// A store migrated only part way (before 0029) has no task_key_aliases: current keys only.
const TASK_ID_BY_CURRENT_KEY = "SELECT id FROM tasks WHERE upper(key) = upper(?) LIMIT 1";

function linkedTaskId(tx: Required<Pick<RunTx, "all">>, targetId: string): string | null {
  const aliases = tx.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'").length > 0;
  const rows = aliases ? tx.all(TASK_ID_BY_KEY, targetId, targetId) : tx.all(TASK_ID_BY_CURRENT_KEY, targetId);
  return ((rows[0] as { id: string } | undefined)?.id ?? null);
}

/** True when the rows carry no project or task link although the folder now names an existing one. */
function unlinked(tx: Required<Pick<RunTx, "run" | "all">>, file: ScopeFacts, row: FactDbRow): boolean {
  if (file.scope === "project" && row.project_id === null) return tx.all("SELECT 1 FROM projects WHERE id = ?", file.targetId).length > 0;
  if (file.scope === "task" && row.task_id === null) return linkedTaskId(tx, file.targetId) !== null;
  return false;
}

/**
 * Re-derives one file's fact rows from its current lines. Disk wins: the rows become exactly the
 * file's fact lines in order. A line still present keeps its provenance and first-seen time (equal
 * lines are matched oldest first); a new line is `authored` until P4's `project` stage attributes it.
 */
function syncFacts(tx: Required<Pick<RunTx, "run" | "all">>, file: ScopeFacts, now: number): boolean {
  const before = tx.all("SELECT * FROM scoped_data WHERE path = ? ORDER BY ordinal", file.path) as FactDbRow[];
  if (before.length === file.facts.length && before.every((row, i) => row.fact === file.facts[i]) && !(before.length > 0 && unlinked(tx, file, before[0]!))) {
    return false;
  }
  const pool = new Map<string, FactDbRow[]>();
  for (const row of before) {
    const list = pool.get(row.fact);
    if (list) list.push(row);
    else pool.set(row.fact, [row]);
  }
  tx.run("DELETE FROM scoped_data WHERE path = ?", file.path);
  // Identity links go by ID (M8-C1): resolve the folder name; an unknown target links nothing.
  const projectId = file.scope === "project" ? ((tx.all("SELECT id FROM projects WHERE id = ?", file.targetId)[0] as { id: string } | undefined)?.id ?? null) : null;
  const taskId = file.scope === "task" ? linkedTaskId(tx, file.targetId) : null;
  file.facts.forEach((fact, i) => {
    const prior = pool.get(fact)?.shift();
    tx.run(
      `INSERT INTO scoped_data (path, ordinal, scope, target_id, project_id, task_id, fact, source, placer_id, placed_at, byte_cost, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      file.path, i + 1, file.scope, file.targetId, projectId, taskId, fact,
      prior?.source ?? "authored", prior?.placer_id ?? null, prior?.placed_at ?? null,
      factByteCost(fact), prior?.first_seen_at ?? now,
    );
  });
  return true;
}
interface ReadDb {
  all(sql: string, ...params: unknown[]): unknown[];
}

const UPSERT = `INSERT INTO context_files
  (path, scope, owner_id, kind, class, state, sha256, bytes, written_sha256, flags_json, first_seen_at, last_seen_at, changed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (path) DO UPDATE SET
    scope = excluded.scope, owner_id = excluded.owner_id, kind = excluded.kind, class = excluded.class,
    state = excluded.state, sha256 = excluded.sha256, bytes = excluded.bytes, written_sha256 = excluded.written_sha256,
    flags_json = excluded.flags_json, last_seen_at = excluded.last_seen_at, changed_at = excluded.changed_at`;

/** One transaction per batch: every row of a rescan lands together or not at all. */
export const handlers = {
  [UPSERT_COMMAND](tx: RunTx, args: { rows: IndexRow[]; facts?: ScopeFacts[]; now?: number }): { upserted: number; factFiles: number } {
    for (const row of args.rows) {
      tx.run(
        UPSERT,
        row.path,
        row.scope,
        row.ownerId,
        row.kind,
        row.class,
        row.state,
        row.sha256,
        row.bytes,
        row.writtenSha256,
        JSON.stringify(row.flags),
        row.firstSeenAt,
        row.lastSeenAt,
        row.changedAt,
      );
    }
    let factFiles = 0;
    if (args.facts && args.facts.length > 0) {
      if (!tx.all) throw new Error("scoped_data sync needs a transaction that reads");
      const now = tx.now?.() ?? args.now ?? Date.now();
      for (const file of args.facts) {
        if (syncFacts({ run: tx.run.bind(tx), all: tx.all.bind(tx) }, file, now)) factFiles += 1;
      }
    }
    return { upserted: args.rows.length, factFiles };
  },
  /**
   * Attributes the newest still-authored line equal to `fact` in `path` to its placement. A line the
   * rescan did not see (an external edit removed it first) attributes nothing; disk still wins.
   */
  [ATTRIBUTE_COMMAND](tx: RunTx, args: AttributeArgs): { attributed: number } {
    const result = tx.run(
      `UPDATE scoped_data SET source = ?, placer_id = ?, placed_at = ?
         WHERE path = ? AND ordinal = (SELECT max(ordinal) FROM scoped_data WHERE path = ? AND fact = ? AND source = 'authored')`,
      args.source, args.placerId, args.placedAt, args.path, args.path, args.fact,
    ) as { changes?: number } | undefined;
    return { attributed: result?.changes ?? 0 };
  },
};

interface DbRow {
  path: string;
  scope: IndexRow["scope"];
  owner_id: string | null;
  kind: IndexRow["kind"];
  class: IndexRow["class"];
  state: IndexRow["state"];
  sha256: string | null;
  bytes: number | null;
  written_sha256: string | null;
  flags_json: string;
  first_seen_at: number;
  last_seen_at: number;
  changed_at: number;
}

export const queries = {
  /** One scope file's indexed facts in file order, with the index's hash of the file they came from. */
  [FACTS_QUERY](db: ReadDb, raw: unknown): { sha256: string | null; state: IndexRow["state"] | null; facts: ScopedFactRow[] } {
    const path = (raw as { path?: unknown } | undefined)?.path;
    if (typeof path !== "string") throw new Error("scoped_data.file needs a path");
    const file = db.all("SELECT sha256, state FROM context_files WHERE path = ?", path)[0] as { sha256: string | null; state: IndexRow["state"] } | undefined;
    const facts = (db.all("SELECT * FROM scoped_data WHERE path = ? ORDER BY ordinal", path) as FactDbRow[]).map(toFact);
    return { sha256: file?.sha256 ?? null, state: file?.state ?? null, facts };
  },
  /** Facts of present scope files, optionally one scope or one target, in path then file order. */
  [SCOPED_DATA_QUERY](db: ReadDb, raw: unknown): ScopedFactRow[] {
    const p = (raw ?? {}) as { scope?: unknown; target_id?: unknown };
    const scope = typeof p.scope === "string" ? p.scope : null;
    const target = typeof p.target_id === "string" ? p.target_id : null;
    return (db.all(
      `SELECT d.* FROM scoped_data d JOIN context_files f ON f.path = d.path
        WHERE f.state = 'present' AND (? IS NULL OR d.scope = ?) AND (? IS NULL OR d.target_id = ?)
        ORDER BY d.path, d.ordinal`,
      scope, scope, target, target,
    ) as FactDbRow[]).map(toFact);
  },
  [LIST_QUERY](db: ReadDb): IndexRow[] {
    return (db.all("SELECT * FROM context_files ORDER BY path") as DbRow[]).map((row) => ({
      path: row.path,
      scope: row.scope,
      ownerId: row.owner_id,
      kind: row.kind,
      class: row.class,
      state: row.state,
      sha256: row.sha256,
      bytes: row.bytes,
      writtenSha256: row.written_sha256,
      flags: JSON.parse(row.flags_json) as IndexRow["flags"],
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      changedAt: row.changed_at,
    }));
  },
};

/** The slice of `@kairos/storage`'s `Storage` this client uses. */
export interface StorageLike {
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** Rows per transaction. A 1,000-change rescan is two transactions; none is held long. */
const BATCH = 500;

export class StorageFileIndex implements FileIndex {
  readonly #storage: StorageLike;
  /** path -> hash whose facts this process last synced. The first rescan after open syncs every file. */
  readonly #synced = new Map<string, string>();

  constructor(storage: StorageLike) {
    this.#storage = storage;
  }

  all(): Promise<IndexRow[]> {
    return this.#storage.query<IndexRow[]>(LIST_QUERY);
  }

  async upsert(rows: IndexRow[], facts: readonly ScopeFacts[] = []): Promise<void> {
    // Rows go first, in the same transaction as the facts, so reads that join the two never see a gap.
    const due = facts.filter((file) => indexableScopeFile(file) && this.#synced.get(file.path) !== file.sha256);
    const batches = Math.max(Math.ceil(rows.length / BATCH), 1);
    for (let b = 0; b < batches; b += 1) {
      const last = b === batches - 1;
      const slice = rows.slice(b * BATCH, (b + 1) * BATCH);
      if (slice.length === 0 && (!last || due.length === 0)) continue;
      await this.#storage.apply(UPSERT_COMMAND, last ? { rows: slice, facts: due } : { rows: slice });
    }
    for (const file of due) this.#synced.set(file.path, file.sha256);
  }

  /** Indexed facts, as `scoped_data.list` returns them. */
  facts(filter: { scope?: ScopeFacts["scope"]; target_id?: string } = {}): Promise<ScopedFactRow[]> {
    return this.#storage.query<ScopedFactRow[]>(SCOPED_DATA_QUERY, filter);
  }

  /** One file's indexed facts and the hash they were derived from. */
  file(path: string): Promise<{ sha256: string | null; state: IndexRow["state"] | null; facts: ScopedFactRow[] }> {
    return this.#storage.query(FACTS_QUERY, { path });
  }

  /** Records a placement's provenance on its indexed line (P4 `project` stage). */
  async attribute(args: AttributeArgs): Promise<number> {
    const outcome = (await this.#storage.apply(ATTRIBUTE_COMMAND, args)) as { result: { attributed: number } };
    return outcome.result.attributed;
  }
}
