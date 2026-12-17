// M5 section 3.2 connection settings [MP] and section 5.5 limits [Proposed].
import type Database from "better-sqlite3";

export const PINNED_SQLITE_VERSION = "3.53.4";
/** "KAIR" (A9). */
export const APPLICATION_ID = 0x4b414952;
export const BUSY_TIMEOUT_MS = 5000;
export const JOURNAL_SIZE_LIMIT = 67_108_864;
export const WRITER_QUEUE_LIMIT = 1024;
export const RECOVERY_PAYLOAD_LIMIT = 65_536;
export const REQUIRED_COMPILE_OPTION = "ENABLE_FTS5";

export const isMac = (platform: NodeJS.Platform = process.platform): boolean => platform === "darwin";

/** Writer settings, in the section 3.2 order, before any other statement. */
export function writerPragmas(platform: NodeJS.Platform = process.platform): string[] {
  const pragmas = [
    "journal_mode = WAL",
    "synchronous = FULL",
    "foreign_keys = ON",
    `busy_timeout = ${BUSY_TIMEOUT_MS}`,
  ];
  if (isMac(platform)) {
    pragmas.push("fullfsync = ON", "checkpoint_fullfsync = ON");
  }
  pragmas.push("trusted_schema = OFF", `journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
  return pragmas;
}

/** The reader applies foreign_keys, busy_timeout, and trusted_schema the same way. */
export function readerPragmas(): string[] {
  return ["foreign_keys = ON", `busy_timeout = ${BUSY_TIMEOUT_MS}`, "trusted_schema = OFF"];
}

export function applyPragmas(db: Database.Database, pragmas: readonly string[]): void {
  for (const pragma of pragmas) {
    db.pragma(pragma);
  }
}

export interface EffectiveSettings {
  sqlite_version: string;
  journal_mode: string;
  synchronous: number;
  foreign_keys: number;
  busy_timeout: number;
  fullfsync: number;
  checkpoint_fullfsync: number;
  trusted_schema: number;
  journal_size_limit: number;
  application_id: number;
  compile_options: string[];
}

/** Reads every value back from SQLite: setting a pragma is not proof that it took (section 3.3). */
export function readSettings(db: Database.Database): EffectiveSettings {
  const simple = (name: string) => db.pragma(name, { simple: true });
  return {
    sqlite_version: String((db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v),
    journal_mode: String(simple("journal_mode")).toLowerCase(),
    synchronous: Number(simple("synchronous")),
    foreign_keys: Number(simple("foreign_keys")),
    busy_timeout: Number(simple("busy_timeout")),
    fullfsync: Number(simple("fullfsync")),
    checkpoint_fullfsync: Number(simple("checkpoint_fullfsync")),
    trusted_schema: Number(simple("trusted_schema")),
    journal_size_limit: Number(simple("journal_size_limit")),
    application_id: Number(simple("application_id")),
    compile_options: (db.pragma("compile_options") as { compile_options: string }[]).map((r) => r.compile_options),
  };
}
