// KAI-193 L1 (M21): an in-process writer on one database file, for suites that run several sync
// hosts in one process (M21-C1 runs 1,000 three-host histories; full daemons would take hours).
// It keeps the better-sqlite3 import inside packages/storage (M5-C9). The connection gets the
// writer's pragmas and the same Writer and SyncCapture kairosd's writer worker uses; durability is
// off because test hosts never outlive their temp folder. Never use it on a live kairos.db.
import Database from "better-sqlite3";
import { SyncCapture } from "./sync-capture.js";
import { Writer } from "./writer.js";

export type InProcessWriter = {
  /** The connection, for test reads and schema edits. */
  db: Database.Database;
  capture: SyncCapture;
  writer: Writer;
  close(): void;
};

export function openInProcessWriter(path: string, options: { now: () => number; label: string }): InProcessWriter {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = OFF");
  db.pragma("foreign_keys = ON");
  db.pragma("trusted_schema = OFF");
  const capture = new SyncCapture(db, { now: options.now, label: options.label });
  const writer = new Writer(db, { now: options.now, capture });
  return { db, capture, writer, close: () => { if (db.open) db.close(); } };
}

/** A read-only connection, for schema checks in tests. */
export function openReadOnlyDatabase(path: string): Database.Database {
  return new Database(path, { readonly: true });
}
