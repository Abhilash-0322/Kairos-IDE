// KAI-110 lane 2: M4 section 7 receipts for the development tool mutations (development.sync,
// development.map, development.contract_*): replay first, then the effect, then the receipt
// commit. The effect is files on disk and development.json, so the receipt row is the generic
// `files.record_result` (files-api/store.ts), which stores the result and changes no domain row.
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../../ksp/handlers.js";
import { FILES_RECEIPT_QUERY, FILES_RECORD_COMMAND } from "../../files-api/store.js";

export interface ReceiptStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export type Receipted = (type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, effect: () => Promise<object>) => Promise<object>;

type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };

export const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));

/** Storage refusals keep their mapped KSP code; anything else propagates. */
export function storageFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the development command", e.details));
  throw error;
}

export function createReceipted(storage: ReceiptStorage, now: () => number = Date.now): Receipted {
  const locks = new Map<string, Promise<void>>();
  async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    locks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  }
  const receiptRow = (id: string) => storage.query<ReceiptRow | null>(FILES_RECEIPT_QUERY, { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): object {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }
  return async (type, raw, fields, role, effect) => {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
    const body = Object.fromEntries(fields.filter((field) => raw[field] !== undefined).map((field) => [field, raw[field]]));
    const meta: CommandMeta = { command_id: commandId, command_type: type, input_hash: inputHash(body), client_role: role };
    return withLock(commandId, async () => {
      try {
        const prior = await receiptRow(commandId);
        if (prior !== null) return answer(prior, meta, true);
        const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
        const at = now();
        if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
        if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
        const result = await effect();
        let outcome: CommandOutcome;
        try {
          outcome = await storage.command(FILES_RECORD_COMMAND, { result }, meta);
        } catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          const committed = await receiptRow(commandId);
          if (committed !== null) return answer(committed, meta, true);
          throw error;
        }
        if (!("result" in outcome)) throw new Error("a development command must commit an ordinary receipt");
        const row = await receiptRow(commandId);
        if (row === null) throw new Error("development command committed without its receipt");
        return answer(row, meta, outcome.replayed);
      } catch (error) {
        return storageFailure(error);
      }
    });
  };
}
