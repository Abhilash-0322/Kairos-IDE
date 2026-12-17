// One receipted P3 transaction over KSP (M4 section 7): replay by command_id, refuse a reused or
// stale command_id, commit, and answer with the stored receipt. Setup and the Git remote
// commands keep their own copies, which also handle journaled operations; this one serves
// ordinary one-transaction commands (M12 device store, M20 attention acknowledge).
import { inputHash, kspError, KSP_LIMITS } from "@kairos/ksp/ksp";
import type { CommandMeta, CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "./handlers.js";
import type { StorageCodeMap } from "./identity.js";

/** @kairos/storage's UUID_V7, restated: this module loads before storage does (startup step 4). */
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface ReceiptedStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}
export type Receipt = { command_id: string; type: string; input_hash: string; committed_at: string; replayed: boolean };
interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }

/** Storage and domain refusals as KSP errors (M5 section 5.3). */
export function mappedStorageError(error: unknown, codes: StorageCodeMap): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (e.code === "S_CONFLICT") return failWith(kspError("E_IDEMPOTENCY_CONFLICT", e.message ?? "command_id reused"));
  if (e.code?.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  const entry = e.code === undefined ? undefined : codes[e.code];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the command", e.details));
  throw error;
}

export type ReceiptedCall = {
  /** The KSP type, which is the receipt's command_type. */
  type: string;
  /** The storage handler name. */
  handler: string;
  /** The body as the client sent it: input_hash covers its `fields` (M4 section 7.3 rule 3). */
  raw: Record<string, unknown>;
  /**
   * KAI-156: the body an older kairosd hashed instead of `raw` (the request extended with what
   * kairosd resolved, such as a task's project_id). A receipt stored under its hash still replays.
   */
  legacyRaw?: Record<string, unknown>;
  /** The body fields hashed into input_hash (unknown fields are ignored, M4-C12). */
  fields: readonly string[];
  role: string;
  /** @kairos/storage STORAGE_CODES, passed in so this module stays storage-free at load. */
  codes: StorageCodeMap;
  /** What the storage handler receives, from the picked body. */
  args?: (body: Record<string, unknown>) => Record<string, unknown>;
  /**
   * KAI-110 lane 3: a file effect that runs after the replay and expiry checks and before the
   * commit (the files API's order); its value is what the storage handler receives.
   */
  effect?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The receipt query (default `receipt.get`). */
  receiptQuery?: string;
  now?: () => number;
};

export async function receipted<T>(storage: ReceiptedStorage, call: ReceiptedCall): Promise<{ result: T; receipt: Receipt }> {
  try {
    const commandId = call.raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return failWith(kspError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7"));
    const pick = (raw: Record<string, unknown>) => Object.fromEntries(call.fields.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]));
    const body = pick(call.raw);
    const meta: CommandMeta = { command_id: commandId, command_type: call.type, input_hash: inputHash(body), client_role: call.role };
    const legacy = call.legacyRaw === undefined ? meta.input_hash : inputHash(pick(call.legacyRaw));
    const query = call.receiptQuery ?? "receipt.get";
    const answer = (row: ReceiptRow, replayed: boolean) => {
      if (row.command_type !== meta.command_type || (row.input_hash !== meta.input_hash && row.input_hash !== legacy)) {
        return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
      }
      return { result: JSON.parse(row.result_json) as T, receipt: { command_id: commandId, type: call.type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed } };
    };
    const prior = await storage.query<ReceiptRow | null>(query, { command_id: commandId });
    if (prior !== null) return answer(prior, true);
    const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
    const now = (call.now ?? Date.now)();
    if (minted > now + 24 * 3_600_000) return failWith(kspError("E_INVALID_ARGUMENT", "command_id is more than 24 hours in the future"));
    if (now - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
    const args = call.effect ? await call.effect(body) : call.args ? call.args(body) : body;
    const outcome = await storage.command(call.handler, args, meta);
    if (!("result" in outcome)) throw new Error(`${call.type} must be an ordinary receipted transaction`);
    const row = await storage.query<ReceiptRow | null>(query, { command_id: commandId });
    if (row === null) throw new Error(`${call.type} committed without its receipt`);
    return answer(row, outcome.replayed);
  } catch (error) {
    return mappedStorageError(error, call.codes);
  }
}
