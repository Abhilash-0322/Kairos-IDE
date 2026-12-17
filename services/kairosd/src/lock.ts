// M1's lock module (M1 section 3): kairosd's singleton lock. It is the one file outside
// packages/storage that may load better-sqlite3 (the M5-C9 exemption), named exactly in the
// .oxlintrc.json packages/storage override and packages/storage/test/boundary.test.mjs. It
// opens only run/kairosd.lock, never kairos.db.
import { createRequire } from "node:module";
import { EXIT, StartupError } from "./files.js";

type Database = { pragma(source: string): unknown; exec(source: string): void; close(): void };
type DatabaseConstructor = new (path: string, options: { timeout: number }) => Database;

const require = createRequire(import.meta.url);

/**
 * M1 section 3: an exclusive SQLite lock on a dedicated file, held for the
 * life of the process. The OS drops it when the process dies, so no staleness
 * logic exists. Only this code opens the file: on POSIX, closing any other
 * descriptor to it would drop the lock.
 */
export function acquireSingletonLock(path: string): { release(): void } {
  const Sqlite = require("better-sqlite3") as DatabaseConstructor;
  let lock: Database | null = null;
  try {
    lock = new Sqlite(path, { timeout: 0 });
    lock.pragma("locking_mode=EXCLUSIVE");
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock?.close();
    const code = (error as { code?: string }).code ?? "";
    if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
      throw new StartupError(EXIT.alreadyRunning, "another kairosd holds the singleton lock");
    }
    throw error;
  }
  const held = lock;
  return { release: () => held.close() };
}
