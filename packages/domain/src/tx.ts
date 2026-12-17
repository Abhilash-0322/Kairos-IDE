// The transaction handle a domain handler receives. @kairos/storage's Tx satisfies it
// structurally (M5 section 5.2), so this package never imports the storage worker.

export interface CommandMetaView {
  command_id: string;
  command_type: string;
  input_hash: string;
  client_role: string;
  expected_revision?: number;
}

export interface DomainTx {
  now(): number;
  newId(): string;
  readonly commandMeta: CommandMetaView | null;
  /** KAI-156: the writer's M21 capture, when it has one; a task key changes only inside `renaming` (M21 5.3). */
  readonly sync?: { renaming<T>(fn: () => T): T } | null;
  run(sql: string, ...params: unknown[]): { changes: number };
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
  expectRevision(table: string, id: string): number;
  appendEvent(type: string, aggregate: { type: string; id: string }, payload: unknown, options?: { operation_id?: string }): number;
}

/** A registered read on the reader worker's read-only connection (M5 section 5.2 `query`). */
export interface DomainQueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}
