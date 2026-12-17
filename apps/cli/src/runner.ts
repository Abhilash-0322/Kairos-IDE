// Runs one Mutation-class command (M4 section 7.1) to a known outcome without
// ever causing a second effect. The rules, in order:
//
// 1. One logical action has one command_id for all of its retries (section 7.2).
// 2. The journal entry is written before the first send, so a CLI killed
//    mid-send still knows the command_id to ask about.
// 3. A lost connection, a timeout, or a retryable error is retried with the
//    same command_id and the same body. kairosd replays the receipt if the
//    command already committed, or waits on its open operation (section 7.3
//    rules 4 and 5). The CLI never mints a new command_id for a retry.
// 4. E_IN_PROGRESS waits at least 1 s before asking again (rule 5), and
//    phase `review` stops: a human must resolve the operation first.
// 5. A non-retryable refusal wrote nothing (rule 7) and stops.
import { inputHash, type KspErr } from "@kairos/ksp/ksp";
import { uuidv7, UUID_V7 } from "@kairos/storage";
import { open, type Connection, type RuntimeAuth } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { KspRequestError, OUTCOME_CODES, TransportError, isRetryable } from "./errors.js";
import { type Journal, type JournalEntry, type JournalStatus, type StoredResponse, redact } from "./journal.js";

/** M4 section 7.3's Receipt, as kairosd returns it once it serves receipts. */
export type DaemonReceipt = { command_id: string; type: string; input_hash: string; committed_at: string; replayed: boolean };

export type RunResult = {
  command_id: string;
  type: string;
  input_hash: string;
  status: JournalStatus;
  response: StoredResponse | null;
  /** The last transport failure, when no response arrived at all. */
  transport: string | null;
  attempts: number;
  /** The receipt kairosd returned, or null when this kairosd does not serve one yet. */
  receipt: DaemonReceipt | null;
  /** Differences between kairosd's receipt and this request; any entry is a kairosd bug. */
  receipt_problems: string[];
  /** False when the journal entry belongs to a different body (an idempotency conflict probe). */
  journaled: boolean;
};

export type RunOptions = {
  endpoint: Endpoint;
  journal: Journal;
  /** A caller-chosen idempotency key (UUIDv7). Absent: the CLI mints one. */
  commandId?: string | undefined;
  /** Retries after the first attempt. */
  retries?: number;
  /** Per-request timeout; above M4's 30 s in-progress wait, so a waiting request is not cut short. */
  timeoutMs?: number;
  /** For tests: replaces real sleeping. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Progress lines for a person (stderr). */
  log?: (line: string) => void;
  /** Connect as role `hook` with a runtime token (an agent's tool shell) instead of `ksp.token`. */
  auth?: RuntimeAuth | undefined;
  /** For tests: reuse one connection instead of opening one per attempt. */
  connect?: () => Promise<Connection>;
};

export const DEFAULT_RETRIES = 5;
export const DEFAULT_TIMEOUT_MS = 35_000;
const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 4_000;
/** M4 section 7.3 rule 5: ask again no sooner than 1 s later. */
const IN_PROGRESS_MIN_MS = 1_000;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads `receipt` from a success body or `details.receipt` from a receipted error (M4 section 7.3). */
export function receiptOf(response: StoredResponse): DaemonReceipt | null {
  const raw = response.ok ? response.body["receipt"] : response.error.details?.["receipt"];
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["command_id"] !== "string" || typeof r["type"] !== "string" || typeof r["input_hash"] !== "string" || typeof r["committed_at"] !== "string" || typeof r["replayed"] !== "boolean") {
    return null;
  }
  return { command_id: r["command_id"], type: r["type"], input_hash: r["input_hash"], committed_at: r["committed_at"], replayed: r["replayed"] };
}

function receiptProblems(receipt: DaemonReceipt | null, commandId: string, type: string, hash: string): string[] {
  if (receipt === null) return [];
  const problems: string[] = [];
  if (receipt.command_id !== commandId) problems.push(`receipt command_id ${receipt.command_id} is not ${commandId}`);
  if (receipt.type !== type) problems.push(`receipt type ${receipt.type} is not ${type}`);
  if (receipt.input_hash !== hash) problems.push(`receipt input_hash ${receipt.input_hash} is not this request's ${hash}`);
  return problems;
}

/** Classifies an error response: a receipted outcome, a refusal, or worth asking again. */
function classify(error: KspErr): "outcome" | "retry" | "review" | "refused" {
  if (error.details?.["receipt"] !== undefined || OUTCOME_CODES.has(error.code)) return "outcome";
  if (error.code === "E_IN_PROGRESS" && error.details?.["phase"] === "review") return "review";
  return isRetryable(error) ? "retry" : "refused";
}

/** Mints or checks a command_id. Exported for the CLI's flag parsing. */
export function commandIdFrom(given: string | undefined, now: () => number = Date.now): string {
  if (given === undefined) return uuidv7(now());
  if (!UUID_V7.test(given)) throw new Error(`--command-id must be a lowercase UUIDv7 (M4 section 7.2), got ${JSON.stringify(given)}`);
  return given;
}

/** Sends a new command: `body` is the request without command_id. */
export function runMutation(type: string, body: Record<string, unknown>, options: RunOptions): Promise<RunResult> {
  const now = options.now ?? Date.now;
  const commandId = commandIdFrom(options.commandId, now);
  return drive(type, commandId, body, options);
}

/** Re-sends a journaled command with its own command_id and the exact original body (`kairos retry`). */
export function resendMutation(entry: JournalEntry, body: Record<string, unknown>, options: Omit<RunOptions, "commandId">): Promise<RunResult> {
  return drive(entry.type, entry.command_id, body, options);
}

async function drive(type: string, commandId: string, body: Record<string, unknown>, options: RunOptions): Promise<RunResult> {
  const { journal, endpoint } = options;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const retries = options.retries ?? DEFAULT_RETRIES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const hash = inputHash(body);
  const iso = () => new Date(now()).toISOString();

  // A journal entry under this command_id for another body or type is left
  // untouched: this send is an idempotency-conflict probe, and kairosd decides it.
  const existing = journal.read(commandId);
  const journaled = existing === null || (existing.type === type && existing.input_hash === hash);
  const { stored, envNames } = redact(type, body);
  const entry: JournalEntry =
    existing !== null && journaled
      ? existing
      : { version: 1, command_id: commandId, type, input_hash: hash, body: stored, env_from_environment: envNames, created_at: iso(), updated_at: iso(), status: "pending", attempts: [], response: null };
  const save = () => {
    if (!journaled) return;
    entry.updated_at = iso();
    journal.write(entry);
  };
  entry.status = "pending";
  save(); // Rule 2: durable before the first send.

  const request = { ...body, command_id: commandId };
  let response: StoredResponse | null = null;
  let transport: string | null = null;
  let attempts = 0;
  let status: JournalStatus = "pending";
  let backoff = BACKOFF_MIN_MS;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    attempts += 1;
    let wait = 0;
    let connection: Connection | null = null;
    try {
      connection = await (options.connect ? options.connect() : open(endpoint, { timeoutMs, ...(options.auth ? { auth: options.auth } : {}) }));
      const answer = await connection.call(type, request, timeoutMs);
      response = { ok: true, body: answer };
      transport = null;
      status = "done";
      entry.attempts.push({ at: iso(), result: "ok" });
    } catch (error) {
      if (error instanceof KspRequestError) {
        response = { ok: false, error: error.error };
        transport = null;
        const kind = classify(error.error);
        entry.attempts.push({ at: iso(), result: error.error.code });
        if (kind === "outcome") status = "failed";
        else if (kind === "refused") status = "refused";
        else if (kind === "review") status = "pending";
        else wait = error.error.code === "E_IN_PROGRESS" ? Math.max(IN_PROGRESS_MIN_MS, backoff) : backoff;
        if (kind === "review") {
          log(`${type} ${commandId}: its operation stopped for review; resolve the attention record, then run: kairos retry ${commandId}`);
          save();
          break;
        }
      } else if (error instanceof TransportError) {
        transport = error.message;
        entry.attempts.push({ at: iso(), result: `transport: ${error.message}` });
        wait = backoff;
      } else {
        throw error; // A bug or an unreadable token: the finally below still closes the connection.
      }
    } finally {
      if (!options.connect) connection?.close();
    }
    save();
    if (status !== "pending") break;
    if (attempt < retries) {
      log(`${type} ${commandId}: attempt ${attempts} ${transport ?? (response && !response.ok ? response.error.code : "?")}; asking again with the same command_id in ${wait} ms`);
      await sleep(wait);
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
    }
  }

  entry.status = status;
  entry.response = response;
  save();
  const receipt = response === null ? null : receiptOf(response);
  return {
    command_id: commandId,
    type,
    input_hash: hash,
    status,
    response,
    transport,
    attempts,
    receipt,
    receipt_problems: receiptProblems(receipt, commandId, type, hash),
    journaled,
  };
}
