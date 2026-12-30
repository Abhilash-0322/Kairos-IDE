// KAI-240: tells a message's sender that it did not arrive, or may not have (M8 section 3.7). kairosd
// types one short line into the sending agent once it waits for input, through the same writer as
// scheduled prompts (deliver.ts): the receivers, the times and the reasons, never a message's text.
//
// The line is no message: it has no schedule row, no sender and no expiry, so nothing is ever said
// about it and two busy agents cannot flood each other. Several messages become one line, and a
// sender hears at most one a minute. A person, a shell, an agent with no live session or without
// Kairos's hooks, and an agent on another Mac are told in the app instead, with no banner, email or iMessage.
//
// The sender's ID comes from the caller's own shell. It only addresses this line: never use it for a
// permission, or as proof of who asked.
import type { DeliveryResult } from "./service.js";
import type { LiveSession } from "./live-session.js";
import type { Undelivered, UndeliveredRow, UndeliveredSender } from "./undelivered-store.js";

/** How often kairosd looks for messages whose sender has to hear. */
export const UNDELIVERED_SWEEP_MS = 10_000;
/** A sender hears at most one line in this time. */
export const UNDELIVERED_GAP_MS = 60_000;
/** How long after a start a sender that is not running yet may still be resumed (launch/restart-engine.ts) before the app is told instead. */
export const UNDELIVERED_RESUME_MS = 120_000;
/** A line names this many messages, then says how many more there are. */
const NAMED = 3;

export interface UndeliveredPorts {
  /** `schedule.undelivered`: what is owed now, and the senders that have a live session. */
  owed(): Promise<Undelivered>;
  /** True when kairosd cannot see this agent wait for input (launch/hooks-off.ts), so a line would never be typed. */
  unseen(agentId: string): Promise<boolean>;
  /** `schedule.live_session`: the sender's live session now. */
  live(agentId: string): Promise<Pick<LiveSession, "id" | "epoch"> | null>;
  /** One try: types `text` if the sender waits for input now; `starting` runs right before the first byte. */
  type(sender: UndeliveredSender, text: string, authorize: () => Promise<string | null>, starting: () => Promise<void>): Promise<DeliveryResult>;
  /** `schedule.undelivered_told`. */
  told(ids: string[], at: number, undo: boolean): Promise<void>;
  /** `schedule.undelivered_notice`. */
  notice(taskId: string, ids: string[], title: string, lines: string[], at: number): Promise<void>;
  now(): number;
  timer(fn: () => void, ms: number): () => void;
  trace(event: string, fields: object): void;
}

const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 300);
const nameOf = (title: string | null, id: string): string => {
  const clean = (title ?? "").replace(/\s+/g, " ").trim();
  return clean === "" ? `agent ${id}` : `"${clean.slice(0, 80)}"`;
};
/** `2026-12-17 01:06`, in the Mac's own time. */
function timeOf(at: number, zone?: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}
/** Why, in kairosd's own words: never the message's text. */
function whyOf(row: UndeliveredRow): string {
  if (row.state === "claimed") return "it may have arrived, so check before you send it again";
  const why = (row.outcome_detail ?? "").replace(/^Prompt was not sent: /, "").replace(/\s+/g, " ").replace(/\.$/, "").trim();
  return why === "" ? "it was not sent" : why.slice(0, 200);
}
const toOf = (row: UndeliveredRow, zone?: string): string => `to ${nameOf(row.agent_title, row.agent_id)} (${timeOf(row.created_at, zone)}): ${whyOf(row)}`;

/** What happened to these messages, as the sender's line and the app's notice say it. */
function outcome(rows: readonly UndeliveredRow[]): string {
  const unclear = rows.filter((r) => r.state === "claimed").length;
  return unclear === 0 ? "did not arrive" : unclear === rows.length ? "may not have arrived" : "did not arrive, or may not have";
}

/** The one line a sending agent gets. */
export function undeliveredLine(rows: readonly UndeliveredRow[], zone?: string): string {
  const named = rows.slice(0, NAMED).map((r) => toOf(r, zone));
  if (rows.length > NAMED) named.push(`and ${rows.length - NAMED} more`);
  return `Kairos: ${rows.length === 1 ? "a message you sent" : `${rows.length} messages you sent`} ${outcome(rows)}: ${named.join("; ")}. Kairos does not send ${rows.length === 1 ? "it" : "them"} again. This line needs no answer.`;
}

/** The app's lines for one task, one per message. */
export function undeliveredNotice(rows: readonly UndeliveredRow[], zone?: string): { title: string; lines: string[] } {
  return {
    title: "Messages to agents did not arrive",
    lines: rows.map((r) => `${r.sender_agent_id === null ? "Message" : `Message from ${nameOf(r.sender_title, r.sender_agent_id)}`} ${toOf(r, zone)}.`),
  };
}

export class UndeliveredTeller {
  readonly #ports: UndeliveredPorts;
  readonly #sweepMs: number;
  readonly #gapMs: number;
  readonly #zone: string | undefined;
  readonly #last = new Map<string, number>();
  #cancel: (() => void) | null = null;
  #sweeping: Promise<void> | null = null;
  #stopped = false;
  #startedAt = Number.NEGATIVE_INFINITY;

  constructor(ports: UndeliveredPorts, options: { sweepMs?: number; gapMs?: number; zone?: string } = {}) {
    this.#ports = ports;
    this.#sweepMs = options.sweepMs ?? UNDELIVERED_SWEEP_MS;
    this.#gapMs = options.gapMs ?? UNDELIVERED_GAP_MS;
    this.#zone = options.zone;
  }

  start(): void {
    this.#startedAt = this.#ports.now();
    this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  /** One pass over everything owed; a call during a pass joins it. Never throws. */
  sweep(): Promise<void> {
    this.#sweeping ??= this.#pass()
      .catch((error: unknown) => this.#ports.trace("undelivered.sweep_failed", { message: reasonOf(error) }))
      .finally(() => { this.#sweeping = null; });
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
    const { rows, senders: running } = await this.#ports.owed();
    const now = this.#ports.now();
    // A check that fails counts as seen, as in agent.get (ksp/identity.ts), and never stops the pass for the others.
    const unseen = await Promise.all(running.map((s) => this.#ports.unseen(s.agent_id).catch(() => false)));
    const senders = running.filter((_, i) => unseen[i] !== true);
    for (const [id, at] of this.#last) if (now - at >= this.#gapMs) this.#last.delete(id);
    const live = new Set(senders.map((s) => s.agent_id));
    const resuming = now - this.#startedAt < UNDELIVERED_RESUME_MS;
    const forApp = Map.groupBy(rows.filter((r) => r.sender_agent_id === null || (!resuming && !live.has(r.sender_agent_id))), (r) => r.task_id);
    const work = [
      ...senders.filter((s) => !s.asking && !this.#last.has(s.agent_id)).map((s) => this.#tell(s, rows.filter((r) => r.sender_agent_id === s.agent_id))),
      ...[...forApp].map(async ([taskId, owed]) => {
        const { title, lines } = undeliveredNotice(owed, this.#zone);
        await this.#ports.notice(taskId, owed.map((r) => r.id), title, lines, now);
        this.#ports.trace("undelivered.noticed", { task_id: taskId, messages: owed.length });
      }),
    ];
    for (const done of await Promise.allSettled(work)) if (done.status === "rejected") this.#ports.trace("undelivered.failed", { message: reasonOf(done.reason) });
  }

  async #tell(sender: UndeliveredSender, rows: UndeliveredRow[]): Promise<void> {
    const ids = rows.map((r) => r.id);
    const at = this.#ports.now();
    let marked = false;
    const result = await this.#ports.type(sender, undeliveredLine(rows, this.#zone), async () => {
      if (this.#stopped) return "kairosd is stopping";
      const now = await this.#ports.live(sender.agent_id);
      return now !== null && now.id === sender.session_id && now.epoch === sender.runtime_epoch ? null : "the session changed";
    }, async () => {
      // Saved before the first byte, so a restart never says it twice.
      await this.#ports.told(ids, at, false);
      marked = true;
    });
    if (result.outcome === "not_sent") {
      if (marked) await this.#ports.told(ids, at, true);
      return;
    }
    this.#last.set(sender.agent_id, at);
    this.#ports.trace("undelivered.told", { agent_id: sender.agent_id, messages: ids.length, outcome: result.outcome });
  }
}
