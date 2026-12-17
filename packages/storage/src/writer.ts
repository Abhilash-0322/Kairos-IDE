// M5 sections 5 and 6: the synchronous core that runs inside the writer worker. It owns the
// only read-write connection to kairos.db. One request at a time; one transaction per mutation.
import type Database from "better-sqlite3";
import { StorageError, toStorageError } from "./errors.js";
import { faultPoint } from "./faults.js";
import { uuidv7 } from "./ids.js";
import { RECOVERY_PAYLOAD_LIMIT } from "./settings.js";
import type { SyncCapture } from "./sync-capture.js";

export interface CommandMeta {
  command_id: string;
  command_type: string;
  input_hash: string;
  client_role: string;
  expected_revision?: number;
}

export type EventRange = [number, number] | null;

export type CommandOutcome =
  | { result: unknown; events: EventRange; replayed: boolean }
  | { pending: { operation_id: string; phase: string } };

export interface ApplyOutcome {
  result: unknown;
  events: EventRange;
}

export type Handler = (tx: Tx, args: unknown) => unknown;

/** A registered read. It sees only get and all, on the reader's read-only connection. */
export interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}
export type Query = (db: QueryDb, params: unknown) => unknown;

/** What a handler module exports. M8, M9, and M1 packages register theirs (section 5.1). */
export interface HandlerModule {
  handlers?: Record<string, Handler>;
  queries?: Record<string, Query>;
}

export const PHASES = ["intended", "applying", "compensating", "review", "applied", "failed", "compensated", "resolved"] as const;
export type Phase = (typeof PHASES)[number];
export const OPEN_PHASES: readonly Phase[] = ["intended", "applying", "compensating", "review"];
export const TERMINAL_PHASES: readonly Phase[] = ["applied", "failed", "compensated", "resolved"];

/** Section 6.5 kind registry. A kind not listed here may not be written. */
export const OPERATION_KINDS = [
  "agent.launch",
  "session.spawn",
  "session.resume",
  "workspace.provision",
  "cleanup.execute",
  "workspace.cleanup",
  "workspace.purge",
  // M9 section 7.6: explicit remote Git and gh commands (KAI-088 lane C).
  "workspace.fetch",
  "workspace.push",
  "workspace.pr_create",
  "workspace.remote_delete",
] as const;

/** Aggregate tables that carry a revision column (section 4.1). */
const REVISIONED = new Set(["projects", "tasks", "agents", "workspaces", "sessions"]);

export interface OperationOptions {
  parent_id?: string;
  task_id?: string;
  command_id?: string;
  command_type?: string;
  input_hash?: string;
  client_role?: string;
}

export interface AdvanceOptions {
  step?: string;
  payload_patch?: Record<string, unknown>;
  outcome?: unknown;
}

interface OperationRow {
  id: string;
  kind: string;
  phase: Phase;
  resource_id: string;
  parent_id: string | null;
  command_id: string | null;
  command_type: string | null;
  input_hash: string | null;
  client_role: string | null;
}

interface ReceiptRow {
  command_id: string;
  command_type: string;
  input_hash: string;
  client_role: string;
  result_json: string;
}

const isPhase = (value: string): value is Phase => (PHASES as readonly string[]).includes(value);

function payloadBytes(json: string): number {
  return Buffer.byteLength(json, "utf8");
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new StorageError("S_CONSTRAINT", `${field} must be a non-empty string`);
  }
  return value;
}

/** The handle a handler receives. Valid only during its transaction. */
export class Tx {
  readonly #writer: Writer;
  readonly #meta: CommandMeta | null;
  /** command_id stamped on events appended now; null when this transaction writes no receipt. */
  #eventCommandId: string | null;
  #eventsAppended = 0;
  #firstSeq: number | null = null;
  #lastSeq: number | null = null;
  #journaled: { operation_id: string } | null = null;
  #finish: { operation_id: string; result: unknown; op: OperationRow } | null = null;
  #onFirstEvent: (() => void) | null;
  #closed = false;

  constructor(writer: Writer, meta: CommandMeta | null, onFirstEvent: (() => void) | null) {
    this.#writer = writer;
    this.#meta = meta;
    this.#eventCommandId = meta?.command_id ?? null;
    this.#onFirstEvent = onFirstEvent;
  }

  #open(): void {
    if (this.#closed) {
      throw new Error("the transaction handle is closed");
    }
  }

  now(): number {
    return this.#writer.now();
  }

  /** M21 change capture on the writer connection, or null when this writer has none (KAI-193). */
  get sync(): SyncCapture | null {
    return this.#writer.capture;
  }

  /** The command this transaction serves, or null inside `apply`. */
  get commandMeta(): CommandMeta | null {
    return this.#meta;
  }

  newId(): string {
    return uuidv7(this.now());
  }

  run(sql: string, ...params: unknown[]): Database.RunResult {
    this.#open();
    return this.#writer.statement(sql).run(...params);
  }

  get(sql: string, ...params: unknown[]): unknown {
    this.#open();
    return this.#writer.statement(sql).get(...params);
  }

  all(sql: string, ...params: unknown[]): unknown[] {
    this.#open();
    return this.#writer.statement(sql).all(...params);
  }

  /** Returns the row's revision; fails with S_REVISION when the command's expected_revision differs. */
  expectRevision(table: string, id: string): number {
    this.#open();
    if (!REVISIONED.has(table)) {
      throw new StorageError("S_CONSTRAINT", `${table} carries no revision`);
    }
    const row = this.#writer.statement(`SELECT revision FROM ${table} WHERE id = ?`).get(id) as { revision: number } | undefined;
    if (row === undefined) {
      throw new StorageError("S_CONSTRAINT", `${table} ${id} does not exist`);
    }
    const expected = this.#meta?.expected_revision;
    if (expected !== undefined && expected !== row.revision) {
      throw new StorageError("S_REVISION", `${table} ${id} is at revision ${row.revision}, not ${expected}`, {
        table,
        id,
        revision: row.revision,
        expected_revision: expected,
      });
    }
    return row.revision;
  }

  appendEvent(
    type: string,
    aggregate: { type: string; id: string },
    payload: unknown,
    options: { operation_id?: string; schema_version?: number } = {},
  ): number {
    this.#open();
    if (this.#eventsAppended === 0 && this.#onFirstEvent) {
      this.#onFirstEvent();
    }
    const info = this.#writer
      .statement(
        `INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, command_id, operation_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        requireText(aggregate.type, "aggregate.type"),
        requireText(aggregate.id, "aggregate.id"),
        requireText(type, "type"),
        options.schema_version ?? 1,
        this.now(),
        this.#eventCommandId,
        options.operation_id ?? null,
        JSON.stringify(payload ?? null),
      );
    const seq = Number(info.lastInsertRowid);
    this.#eventsAppended += 1;
    this.#firstSeq ??= seq;
    this.#lastSeq = seq;
    return seq;
  }

  openOperation(kind: string, resource_id: string, payload: unknown, options: OperationOptions = {}): string {
    this.#open();
    if (!(OPERATION_KINDS as readonly string[]).includes(kind)) {
      throw new StorageError("S_CONSTRAINT", `operation kind ${kind} is not in the section 6.5 registry`);
    }
    const recovery = JSON.stringify(payload ?? {});
    if (payloadBytes(recovery) > RECOVERY_PAYLOAD_LIMIT) {
      throw new StorageError("S_CONSTRAINT", `recovery_payload is over ${RECOVERY_PAYLOAD_LIMIT} bytes`);
    }
    let command: Pick<OperationRow, "command_id" | "command_type" | "input_hash" | "client_role"> = {
      command_id: options.command_id ?? null,
      command_type: options.command_type ?? null,
      input_hash: options.input_hash ?? null,
      client_role: options.client_role ?? null,
    };
    const carriesThisCommand = this.#meta !== null && options.command_id === this.#meta.command_id;
    if (carriesThisCommand && this.#meta !== null) {
      // A journaled command (section 6.3 rule 4): the operation carries the command, and this
      // transaction writes no receipt. Its events must therefore carry a null command_id.
      if (this.#eventsAppended > 0) {
        throw new Error("open the command's operation before appending any event in its transaction");
      }
      command = {
        command_id: this.#meta.command_id,
        command_type: options.command_type ?? this.#meta.command_type,
        input_hash: options.input_hash ?? this.#meta.input_hash,
        client_role: options.client_role ?? this.#meta.client_role,
      };
      if (command.command_type !== this.#meta.command_type || command.input_hash !== this.#meta.input_hash) {
        throw new StorageError("S_CONSTRAINT", "a journaled command's operation must copy its command_type and input_hash");
      }
      this.#journaled = { operation_id: "" };
      this.#eventCommandId = null;
    }
    const open = this.#writer
      .statement(`SELECT id FROM operations WHERE resource_id = ? AND phase IN ('intended','applying','compensating','review')`)
      .get(resource_id) as { id: string } | undefined;
    if (open !== undefined) {
      throw new StorageError("S_OPERATION_OPEN", `operation ${open.id} is open on ${resource_id}`, { operation_id: open.id, resource_id });
    }
    const id = this.newId();
    const now = this.now();
    this.#writer
      .statement(
        `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, parent_id, command_id, command_type,
           input_hash, client_role, task_id, created_at, updated_at)
         VALUES (?, ?, 'intended', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        resource_id,
        recovery,
        options.parent_id ?? null,
        command.command_id,
        command.command_type,
        command.input_hash,
        command.client_role,
        options.task_id ?? null,
        now,
        now,
      );
    if (carriesThisCommand && this.#journaled !== null) {
      this.#journaled.operation_id = id;
    }
    return id;
  }

  advanceOperation(id: string, phase: string, options: AdvanceOptions = {}): void {
    this.#open();
    if (!isPhase(phase)) {
      throw new StorageError("S_CONSTRAINT", `unknown phase ${phase}`);
    }
    const patch = options.payload_patch === undefined ? null : JSON.stringify(options.payload_patch);
    if (patch !== null) {
      const merged = this.#writer
        .statement("SELECT json_patch(recovery_payload, ?) AS merged FROM operations WHERE id = ?")
        .get(patch, id) as { merged: string } | undefined;
      if (merged !== undefined && payloadBytes(merged.merged) > RECOVERY_PAYLOAD_LIMIT) {
        throw new StorageError("S_CONSTRAINT", `recovery_payload is over ${RECOVERY_PAYLOAD_LIMIT} bytes`);
      }
    }
    const now = this.now();
    const terminal = (TERMINAL_PHASES as readonly string[]).includes(phase);
    const info = this.#writer
      .statement(
        `UPDATE operations SET phase = ?, step = coalesce(?, step),
           recovery_payload = CASE WHEN ? IS NULL THEN recovery_payload ELSE json_patch(recovery_payload, ?) END,
           outcome_json = coalesce(?, outcome_json), updated_at = ?,
           finished_at = CASE WHEN ? THEN ? ELSE finished_at END
         WHERE id = ?`,
      )
      .run(
        phase,
        options.step ?? null,
        patch,
        patch,
        options.outcome === undefined ? null : JSON.stringify(options.outcome),
        now,
        terminal ? 1 : 0,
        now,
        id,
      );
    if (info.changes !== 1) {
      throw new StorageError("S_CONSTRAINT", `operation ${id} does not exist`);
    }
  }

  /**
   * Writes the receipt of the command an operation carries, in this transaction, after its events
   * (section 6.3 rule 4, D4-M5-1). The operation must be terminal when the transaction ends.
   */
  finishCommand(operation_id: string, result: unknown): void {
    this.#open();
    if (this.#meta !== null) {
      throw new Error("finishCommand runs in apply, not in the command's own transaction");
    }
    if (this.#finish !== null) {
      throw new Error("one transaction writes at most one receipt");
    }
    if (this.#eventsAppended > 0) {
      throw new Error("call finishCommand before appending the transaction's events");
    }
    const op = this.#writer.statement("SELECT * FROM operations WHERE id = ?").get(operation_id) as OperationRow | undefined;
    if (op === undefined || op.command_id === null) {
      throw new StorageError("S_CONSTRAINT", `operation ${operation_id} carries no command`);
    }
    this.#finish = { operation_id, result, op };
    this.#eventCommandId = op.command_id;
  }

  /** @internal */
  close(): { journaled: { operation_id: string } | null; finish: { result: unknown; op: OperationRow } | null; events: EventRange } {
    this.#closed = true;
    const events: EventRange = this.#firstSeq === null || this.#lastSeq === null ? null : [this.#firstSeq, this.#lastSeq];
    return { journaled: this.#journaled, finish: this.#finish, events };
  }

  /** @internal */
  get eventsAppended(): number {
    return this.#eventsAppended;
  }
}

export interface WriterOptions {
  now?: () => number;
  /** M21 change capture bound to `db` (KAI-193). */
  capture?: SyncCapture;
}

export class Writer {
  readonly db: Database.Database;
  readonly #handlers = new Map<string, Handler>();
  readonly #statements = new Map<string, Database.Statement>();
  readonly #now: () => number;
  readonly capture: SyncCapture | null;
  lastCheckpointAt: number | null = null;

  constructor(db: Database.Database, options: WriterOptions = {}) {
    this.db = db;
    this.#now = options.now ?? Date.now;
    this.capture = options.capture ?? null;
  }

  now(): number {
    return this.#now();
  }

  statement(sql: string): Database.Statement {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  register(module: HandlerModule): void {
    for (const [name, handler] of Object.entries(module.handlers ?? {})) {
      if (this.#handlers.has(name)) {
        throw new Error(`handler ${name} is registered twice`);
      }
      this.#handlers.set(name, handler);
    }
  }

  #handler(name: string): Handler {
    const handler = this.#handlers.get(name);
    if (handler === undefined) {
      throw new StorageError("S_CONSTRAINT", `no handler named ${name} is registered`);
    }
    return handler;
  }

  #begin(): void {
    this.db.exec("BEGIN IMMEDIATE");
  }

  #rollback(): void {
    if (this.db.inTransaction) {
      this.db.exec("ROLLBACK");
    }
  }

  #replayed(receipt: ReceiptRow): CommandOutcome {
    const range = this.statement("SELECT min(seq) AS first, max(seq) AS last FROM events WHERE command_id = ?").get(receipt.command_id) as {
      first: number | null;
      last: number | null;
    };
    const events: EventRange = range.first === null || range.last === null ? null : [range.first, range.last];
    return { result: JSON.parse(receipt.result_json), events, replayed: true };
  }

  #insertReceipt(op: Pick<ReceiptRow, "command_id" | "command_type" | "input_hash" | "client_role">, result: unknown): void {
    this.statement(
      `INSERT INTO command_receipts (command_id, command_type, input_hash, client_role, result_json, committed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(op.command_id, op.command_type, op.input_hash, op.client_role, JSON.stringify(result ?? null), this.now());
  }

  /** Section 5.2 `command`: replay lookup, handler, event append, receipt insert, in one transaction. */
  command(name: string, args: unknown, meta: CommandMeta): CommandOutcome {
    const command_id = requireText(meta?.command_id, "command_id");
    requireText(meta.command_type, "command_type");
    requireText(meta.input_hash, "input_hash");
    requireText(meta.client_role, "client_role");
    const handler = this.#handler(name);

    // Replay matches on (command_id, command_type, input_hash); checked before anything runs or waits.
    const receipt = this.statement("SELECT * FROM command_receipts WHERE command_id = ?").get(command_id) as ReceiptRow | undefined;
    if (receipt !== undefined) {
      if (receipt.command_type === meta.command_type && receipt.input_hash === meta.input_hash) {
        return this.#replayed(receipt);
      }
      throw new StorageError("S_CONFLICT", `command ${command_id} was already used with another type or input`, { command_id });
    }
    const open = this.statement("SELECT id, phase, command_type, input_hash FROM operations WHERE command_id = ?").get(command_id) as
      | { id: string; phase: string; command_type: string; input_hash: string }
      | undefined;
    if (open !== undefined) {
      if (open.command_type === meta.command_type && open.input_hash === meta.input_hash) {
        return { pending: { operation_id: open.id, phase: open.phase } };
      }
      throw new StorageError("S_CONFLICT", `command ${command_id} is open with another type or input`, { command_id });
    }

    let tx: Tx | null = null;
    try {
      this.#begin();
      faultPoint("F1");
      tx = new Tx(this, meta, () => faultPoint("F2"));
      const result = handler(tx, args);
      if (tx.eventsAppended === 0) {
        faultPoint("F2");
      }
      faultPoint("F3");
      const closed = tx.close();
      if (closed.journaled !== null) {
        const op = this.statement("SELECT phase FROM operations WHERE id = ?").get(closed.journaled.operation_id) as { phase: string };
        faultPoint("F4");
        this.db.exec("COMMIT");
        faultPoint("F5");
        return { pending: { operation_id: closed.journaled.operation_id, phase: op.phase } };
      }
      this.#insertReceipt(meta, result);
      faultPoint("F4");
      this.db.exec("COMMIT");
      faultPoint("F5");
      return { result: result ?? null, events: closed.events, replayed: false };
    } catch (error) {
      tx?.close();
      this.#rollback();
      throw toStorageError(error);
    }
  }

  /** Section 5.2 `apply`: an internal transition with no receipt, unless its handler calls finishCommand. */
  apply(name: string, args: unknown): ApplyOutcome {
    const handler = this.#handler(name);
    let tx: Tx | null = null;
    try {
      this.#begin();
      tx = new Tx(this, null, null);
      const result = handler(tx, args);
      const closed = tx.close();
      if (closed.finish !== null) {
        const { op } = closed.finish;
        const now = this.statement("SELECT phase FROM operations WHERE id = ?").get(op.id) as { phase: string };
        if (!(TERMINAL_PHASES as readonly string[]).includes(now.phase)) {
          throw new StorageError("S_CONSTRAINT", `finishCommand needs operation ${op.id} terminal, not ${now.phase}`);
        }
        this.#insertReceipt(
          {
            command_id: op.command_id!,
            command_type: op.command_type!,
            input_hash: op.input_hash!,
            client_role: op.client_role!,
          },
          closed.finish.result,
        );
      }
      this.db.exec("COMMIT");
      return { result: result ?? null, events: closed.events };
    } catch (error) {
      tx?.close();
      this.#rollback();
      throw toStorageError(error);
    }
  }

  /** Section 5.2 `operations.open`: open operations, children before parents. */
  openOperations(): unknown[] {
    return this.statement(
      `WITH RECURSIVE depth(id, d) AS (
         SELECT id, 0 FROM operations WHERE parent_id IS NULL
         UNION ALL
         SELECT o.id, depth.d + 1 FROM operations o JOIN depth ON o.parent_id = depth.id)
       SELECT o.*, depth.d AS depth FROM operations o JOIN depth USING (id)
       WHERE o.phase IN ('intended','applying','compensating','review')
       ORDER BY depth.d DESC, o.created_at, o.id`,
    ).all();
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"): void {
    this.db.pragma(`wal_checkpoint(${mode})`);
    this.lastCheckpointAt = this.now();
  }
}
