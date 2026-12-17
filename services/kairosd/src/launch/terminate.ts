// Terminate is an ordinary mutation, not a journal operation. Storage commits state and receipt
// before this driver sends the idempotent host request. A crash is reconciled from durable state.
import { kspError } from "@kairos/ksp/ksp";
import type { CommandMeta } from "@kairos/storage";
import type { HostResponse } from "../host-link.js";
import { KspFailure } from "../ksp/handlers.js";
import { inputHash, type HostSummary } from "../state.js";
import type { LaunchStorage } from "./pipeline.js";

interface PendingTermination { session_id: string; runtime_epoch: number; grace_ms: number | null }
interface Receipt { command_type: string; input_hash: string; result_json: string; committed_at: number }
export interface TerminateHost {
  list(): Promise<HostSummary[] | null>;
  terminate(body: Record<string, unknown>): Promise<HostResponse>;
}
export interface DurableTerminatorOptions {
  storage: LaunchStorage;
  /** Only an attached host: termination never starts a host or agent. */
  host(): Promise<TerminateHost>;
  trace(event: string, fields: object): void;
  /** The daemon reloads durable views after commit. It must not mirror a receipt only in memory. */
  committed?(key: { session_id: string; runtime_epoch: number }): Promise<void>;
}

const fail = (code: string, message: string, details?: Record<string, unknown>): never => { throw new KspFailure(kspError(code, message, details)); };

export class DurableTerminator {
  readonly #options: DurableTerminatorOptions;
  #queue: Promise<void> = Promise.resolve();
  constructor(options: DurableTerminatorOptions) { this.#options = options; }

  async terminate(body: Record<string, unknown>, clientRole: string): Promise<object> {
    if (typeof body["command_id"] !== "string" || typeof body["session_id"] !== "string" || !Number.isInteger(body["runtime_epoch"])) return fail("E_SCHEMA", "session.terminate needs command_id and a generation key");
    const meta: CommandMeta = { command_id: body["command_id"], command_type: "session.terminate", input_hash: inputHash(body), client_role: clientRole };
    const prior = await this.#options.storage.query<Receipt | null>("receipt.get", { command_id: meta.command_id });
    if (prior !== null) return this.#answer(prior, meta, true);
    let outcome;
    try {
      outcome = await this.#options.storage.command("launch.terminate", body, meta);
    } catch (error) {
      const refusal = error as { code?: string; message?: string; details?: Record<string, unknown> };
      if (refusal.code === "E_INTERNAL") this.#options.trace("attention.terminate_invariant", refusal.details ?? {});
      if (refusal.code === "S_CONFLICT") return fail("E_IDEMPOTENCY_CONFLICT", "command_id was already used for another request");
      if (refusal.code?.startsWith("E_")) return fail(refusal.code, refusal.message ?? refusal.code, refusal.details);
      throw error;
    }
    if (!("result" in outcome)) throw new Error("terminate must not create a journal operation");
    const key = { session_id: body["session_id"], runtime_epoch: body["runtime_epoch"] as number };
    if (!outcome.replayed) {
      // No host response gates this command's durable acknowledgement.
      this.#queue = this.#queue.then(async () => {
        try { await this.#options.committed?.(key); }
        catch { this.#options.trace("attention.terminate_publish_failed", key); }
        await this.#send(key);
      }).catch(() => this.#options.trace("attention.terminate_pending", key));
    }
    const receipt = await this.#options.storage.query<Receipt | null>("receipt.get", { command_id: meta.command_id });
    if (receipt === null) throw new Error("terminate committed without its receipt");
    return this.#answer(receipt, meta, outcome.replayed);
  }

  #answer(receipt: Receipt, meta: CommandMeta, replayed: boolean): object {
    if (receipt.command_type !== meta.command_type || receipt.input_hash !== meta.input_hash) return fail("E_IDEMPOTENCY_CONFLICT", "command_id was already used for another request");
    return { ...JSON.parse(receipt.result_json) as Record<string, unknown>, receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(receipt.committed_at).toISOString(), replayed } };
  }

  async #send(key: { session_id: string; runtime_epoch: number }): Promise<void> {
    const pending = await this.#options.storage.query<PendingTermination[]>("launch.terminate_pending");
    const row = pending.find((item) => item.session_id === key.session_id && item.runtime_epoch === key.runtime_epoch);
    if (row === undefined) return;
    const host = await this.#options.host();
    const reports = await host.list();
    const runtime = reports?.find((item) => item.session_id === key.session_id && item.runtime_epoch === key.runtime_epoch);
    if (runtime === undefined || !["running", "spawning"].includes(runtime.state)) return;
    const response = await host.terminate({ ...key, grace_ms: row.grace_ms ?? 1_000 });
    if (!response.ok) this.#options.trace("attention.terminate_pending", { ...key, code: response.error.code });
  }

  /** Startup may retry idempotent termination from durable intent, never resume or spawn. */
  async recover(): Promise<void> {
    const pending = await this.#options.storage.query<PendingTermination[]>("launch.terminate_pending");
    for (const key of pending) {
      try { await this.#send(key); } catch { this.#options.trace("attention.terminate_pending", { session_id: key.session_id, runtime_epoch: key.runtime_epoch }); }
    }
  }

  settled(): Promise<void> { return this.#queue; }
}
