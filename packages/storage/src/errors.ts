// M5 section 5.3 result codes. M4 owns the KSP names; this package never imports packages/ksp
// (outline 1.2, WP-1), so the KSP column lives here as plain strings for the mapper in kairosd.

export const STORAGE_CODES = {
  S_CONFLICT: { retryable: false, ksp: "E_IDEMPOTENCY_CONFLICT" },
  S_REVISION: { retryable: false, ksp: "E_REVISION_CONFLICT" },
  S_CONSTRAINT: { retryable: false, ksp: "E_INTERNAL" },
  S_OPERATION_OPEN: { retryable: true, ksp: "E_OPERATION_OPEN" },
  S_BUSY: { retryable: true, ksp: "E_BUSY" },
  S_QUEUE_FULL: { retryable: true, ksp: "E_BUSY" },
  S_FULL: { retryable: false, ksp: "E_DISK_FULL" },
  S_IO: { retryable: false, ksp: "E_STORAGE" },
  S_CORRUPT: { retryable: false, ksp: "E_STORAGE" },
  S_ASSERT: { retryable: false, ksp: "E_STORAGE" },
  S_SCHEMA: { retryable: false, ksp: "E_STORAGE" },
} as const;

export type StorageCode = keyof typeof STORAGE_CODES;

/** Codes a handler may throw for its own domain answer (section 5.3 S_CONSTRAINT row). */
export interface WireError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class StorageError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    this.retryable = code in STORAGE_CODES ? STORAGE_CODES[code as StorageCode].retryable : false;
    this.details = details;
  }

  toWire(): WireError {
    const wire: WireError = { code: this.code, message: this.message, retryable: this.retryable };
    if (this.details !== undefined) {
      wire.details = this.details;
    }
    return wire;
  }

  static fromWire(wire: WireError): StorageError {
    return new StorageError(wire.code, wire.message, wire.details);
  }
}

export function isStorageCode(code: string): code is StorageCode {
  return code in STORAGE_CODES;
}

/**
 * A handler's `details`, as plain JSON so it survives the worker's MessagePort and the KSP wire.
 * Only a plain object is carried; anything JSON cannot hold (a cycle, a BigInt) is reported as
 * dropped rather than failing the reply.
 */
function handlerDetails(details: unknown): Record<string, unknown> | undefined {
  if (details === null || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  try {
    return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  } catch (error) {
    return { details_dropped: (error as Error).message };
  }
}

/** Maps a better-sqlite3 SqliteError (or anything thrown inside a transaction) to a StorageError. */
export function toStorageError(error: unknown): StorageError {
  if (error instanceof StorageError) {
    return error;
  }
  const err = error as { code?: unknown; message?: unknown; name?: unknown; details?: unknown };
  const message = typeof err?.message === "string" ? err.message : String(error);
  const code = typeof err?.code === "string" ? err.code : "";
  if (err?.name === "SqliteError" || code.startsWith("SQLITE_")) {
    if (code.startsWith("SQLITE_CONSTRAINT")) {
      if (/UNIQUE constraint failed: operations\.resource_id/.test(message)) {
        return new StorageError("S_OPERATION_OPEN", "another open operation holds the resource");
      }
      return new StorageError("S_CONSTRAINT", message, { sqlite: code });
    }
    if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
      return new StorageError("S_BUSY", message, { sqlite: code });
    }
    if (code === "SQLITE_FULL") {
      return new StorageError("S_FULL", message, { sqlite: code });
    }
    if (code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB") {
      return new StorageError("S_CORRUPT", message, { sqlite: code });
    }
    if (code.startsWith("SQLITE_IOERR") || code.startsWith("SQLITE_CANTOPEN") || code === "SQLITE_READONLY") {
      return new StorageError("S_IO", message, { sqlite: code });
    }
    return new StorageError("S_IO", message, { sqlite: code });
  }
  // A handler's own domain answer keeps its code, message, and details (for example
  // E_SPAWN_CONFLICT with the session_id that holds the spawn).
  if (code !== "") {
    return new StorageError(code, message, handlerDetails(err.details));
  }
  return new StorageError("S_INTERNAL", message);
}
