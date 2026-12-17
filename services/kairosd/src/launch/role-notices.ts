// KAI-236: tells live agents that a task's orchestrator changed. The user moves the role with
// agent.update; that transaction marks each agent that has to hear about it (@kairos/domain
// agent-role.ts). This types the message once the agent waits for input, through the same writer as
// scheduled prompts (schedule/deliver.ts), and clears the mark. The new orchestrator gets Kairos's
// built-in orchestrator prompt and the project's signed contract, as its launch would have.
//
// A mark is cleared once its message may have left kairosd, so an agent is never told twice. An agent
// that is busy, asleep, at an approval prompt, or at a question keeps its mark for a later sweep or
// its next launch. Nobody is typed over: a session the user typed into lately waits (INPUT_QUIET_MS).
import { roleMessage } from "@kairos/domain/development";
import type { OwedRoleNotice } from "@kairos/domain";
import type { DeliveryResult } from "../schedule/service.js";
import { INPUT_QUIET_MS } from "./idle-exit.js";

/** How often kairosd looks for agents to tell; a role change also asks for a sweep at once. */
export const ROLE_NOTICE_SWEEP_MS = 10_000;

export interface RoleNoticePorts {
  /** `agent.role_notices`: every owed notice whose agent has a live session. */
  owed(): Promise<OwedRoleNotice[]>;
  /** The project's signed orchestrator contract, or null. */
  contract(projectId: string): Promise<string | null>;
  /** One try: types `text` if the agent waits for input now; `authorize` runs right before the first byte. */
  type(notice: OwedRoleNotice, text: string, authorize: () => Promise<string | null>): Promise<DeliveryResult>;
  /** `agent.role_told`: clears the mark unless a newer change replaced it. */
  told(notice: OwedRoleNotice): Promise<void>;
  now(): number;
  timer(fn: () => void, ms: number): () => void;
  trace(event: string, fields: object): void;
}

const keyOf = (k: { session_id: string; runtime_epoch: number }) => `${k.session_id}\u0000${k.runtime_epoch}`;
const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 300);

export class RoleNoticeTeller {
  readonly #ports: RoleNoticePorts;
  readonly #sweepMs: number;
  readonly #quietMs: number;
  readonly #typed = new Map<string, number>();
  #cancel: (() => void) | null = null;
  #sweeping: Promise<void> | null = null;
  #again = false;
  #stopped = false;

  constructor(ports: RoleNoticePorts, options: { sweepMs?: number; quietMs?: number } = {}) {
    this.#ports = ports;
    this.#sweepMs = options.sweepMs ?? ROLE_NOTICE_SWEEP_MS;
    this.#quietMs = options.quietMs ?? INPUT_QUIET_MS;
  }

  start(): void { this.#arm(); }

  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  /** A client typed into the session. */
  touch(key: { session_id: string; runtime_epoch: number }): void { this.#typed.set(keyOf(key), this.#ports.now()); }

  /** One pass over everything owed. A call during a pass runs one more after it, so no change is missed. */
  sweep(): Promise<void> {
    if (this.#sweeping !== null) { this.#again = true; return this.#sweeping; }
    this.#sweeping = (async () => {
      do { this.#again = false; await this.#pass(); } while (this.#again && !this.#stopped);
    })().finally(() => { this.#sweeping = null; });
    return this.#sweeping;
  }

  #arm(): void {
    if (this.#stopped || this.#cancel !== null) return;
    this.#cancel = this.#ports.timer(() => {
      this.#cancel = null;
      void this.sweep().finally(() => this.#arm());
    }, this.#sweepMs);
  }

  async #pass(): Promise<void> {
    if (this.#stopped) return;
    let owed: OwedRoleNotice[];
    try { owed = await this.#ports.owed(); } catch (error) {
      this.#ports.trace("role_notice.sweep_failed", { message: reasonOf(error) });
      return;
    }
    const quietSince = this.#ports.now() - this.#quietMs;
    for (const [key, at] of this.#typed) if (at <= quietSince) this.#typed.delete(key);
    await Promise.all(owed.filter((n) => !this.#typed.has(keyOf(n))).map((n) => this.#tell(n).catch((error: unknown) => {
      this.#ports.trace("role_notice.failed", { agent_id: n.agent_id, message: reasonOf(error) });
    })));
  }

  async #tell(notice: OwedRoleNotice): Promise<void> {
    const contract = notice.notice === "appointed" ? await this.#ports.contract(notice.project_id).catch(() => null) : null;
    const text = roleMessage({ notice: notice.notice, taskKey: notice.task_key, taskTitle: notice.task_title, orchestrators: notice.orchestrators, others: notice.others, contract });
    const result = await this.#ports.type(notice, text, async () => {
      if (this.#stopped) return "kairosd is stopping";
      if (this.#typed.has(keyOf(notice))) return "the user is typing";
      const fresh = (await this.#ports.owed()).find((n) => n.agent_id === notice.agent_id);
      return fresh !== undefined && fresh.notice_at === notice.notice_at && keyOf(fresh) === keyOf(notice) ? null : "the role or the session changed";
    });
    if (result.outcome === "not_sent") return;
    this.#ports.trace("role_notice.told", { agent_id: notice.agent_id, task_id: notice.task_key, notice: notice.notice, outcome: result.outcome });
    await this.#ports.told(notice);
  }
}
