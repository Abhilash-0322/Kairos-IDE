// Durable semantic events are invalidation signals, never deltas or command replays.
// Storage remains the transaction authority. This hub only reads committed rows.
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { KSP_LIMITS, SENT_LIMITS, kspError } from "@kairos/ksp/ksp";
import { failWith, type RequestContext } from "./handlers.js";

export interface EventReader {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}
export type EventRow = {
  seq: number; aggregate_type: string; aggregate_id: string; type: string;
  schema_version: number; occurred_at: number; payload_json: string;
};
export const EVENT_QUERY_MODULE = new URL("./event-queries.js", import.meta.url).href;
export type EventBounds = { floor: number; head: number };
/** All fields must come from ONE SQLite read snapshot. pending is capped at pendingLimit. */
export type EventPage = EventBounds & { events: EventRow[]; pending: number };
export interface Subscriber {
  readonly id: number;
  readonly socket: Socket;
  /** true means accepted exactly once, including socket.write(false); false means not sent. */
  sendEvent(type: string, body: object): boolean;
}
export type EventHubLimits = {
  eventQueueMax: number; maxSubscriptions: number; socketSendBudget: number; pageSize: number; pollMs: number;
};
export const EVENT_HUB_LIMITS: Readonly<EventHubLimits> = Object.freeze({
  eventQueueMax: KSP_LIMITS.event_queue_max, maxSubscriptions: SENT_LIMITS.max_subscriptions,
  socketSendBudget: KSP_LIMITS.socket_send_budget, pageSize: 256, pollMs: 1_000,
});
export type EventSubscriptionReply = { subscription_id: string; cursor: string };
/**
 * M12 project scope: the seqs of one page a remote device may see. Skipped rows still advance
 * the cursor, so a resume never re-reads them and the stream stays gap-free for what it admits.
 */
export type EventAdmit = (rows: readonly EventRow[]) => Promise<ReadonlySet<number>>;
// Opaque, install-scoped, restart-stable cursor. Root supplies the existing durable install ID.
export function encodeEventCursor(seq: number, scope: string): string {
  if (!Number.isSafeInteger(seq) || seq < 0 || scope.length === 0 || scope.length > 128 || scope.includes(":")) throw new Error("invalid event cursor input");
  return Buffer.from(`e1:${scope}:${seq}`, "utf8").toString("base64url");
}
export function decodeEventCursor(cursor: string, scope: string): number | null {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const prefix = `e1:${scope}:`;
  if (Buffer.from(text, "utf8").toString("base64url") !== cursor || !text.startsWith(prefix)) return null;
  const digits = text.slice(prefix.length);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(digits)) return null;
  const seq = Number(digits);
  return Number.isSafeInteger(seq) ? seq : null;
}
class EventDataError extends Error {}
type Subscription = {
  id: string; connection: Subscriber; types: string[] | null; cursor: number; admit: EventAdmit | null;
  /** Fixed durable replay cut at subscribe time; only later live traffic uses the queue bound. */
  replayThrough: number | null;
  active: boolean; ended: boolean; pumping: boolean; again: boolean; scheduled: NodeJS.Immediate | null;
};
export type EventHubOptions = {
  reader: EventReader; cursorScope: string; trace: (event: string, fields: object) => void;
  limits?: Partial<EventHubLimits>;
};
export class EventHub {
  readonly #reader: EventReader;
  readonly #scope: string;
  readonly #trace: EventHubOptions["trace"];
  readonly limits: Readonly<EventHubLimits>;
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #connections = new Map<Subscriber, { subscriptions: Set<Subscription>; close: () => void; drain: (() => void) | null }>();
  #poll: NodeJS.Timeout | null = null;
  #closed = false;
  readonly stats = { delivered: 0, overruns: 0, expired: 0, readFailures: 0 };
  constructor(options: EventHubOptions) {
    this.#reader = options.reader; this.#scope = options.cursorScope; this.#trace = options.trace;
    encodeEventCursor(0, this.#scope);
    const limits = { ...EVENT_HUB_LIMITS, ...options.limits };
    for (const [key, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < (key === "pollMs" ? 0 : 1)) throw new Error(`invalid event hub limit ${key}`);
    }
    if (limits.pageSize > 500) throw new Error("event page exceeds the existing list bound");
    this.limits = Object.freeze(limits);
  }
  get size(): number { return this.#subscriptions.size; }
  #record(event: string, fields: object): void {
    try { this.#trace(event, fields); } catch { /* Diagnostics never change delivery. */ }
  }
  #writable(connection: Subscriber): boolean {
    return !connection.socket.destroyed && !connection.socket.writableEnded;
  }
  async subscribe(request: RequestContext, connection: Subscriber, body: Record<string, unknown>, admit: EventAdmit | null = null): Promise<EventSubscriptionReply> {
    if (request.socket !== connection.socket || request.connectionId !== connection.id) return failWith(kspError("E_INVALID_ARGUMENT", "subscription connection does not match its request"));
    if (request.role === "hook") return failWith(kspError("E_ROLE_FORBIDDEN", "event subscription requires desktop/cli"));
    if (this.#closed || !this.#writable(connection)) return failWith(kspError("E_NOT_READY", "event subscription is stopping"));
    const after = body["after"];
    const rawTypes = body["types"];
    if (after !== null && typeof after !== "string") return failWith(kspError("E_INVALID_ARGUMENT", "after must be an opaque cursor or null"));
    if (rawTypes !== null && (!Array.isArray(rawTypes) || rawTypes.length < 1 || rawTypes.length > 64 || rawTypes.some((type) => typeof type !== "string" || type.length === 0 || type.length > 128))) return failWith(kspError("E_INVALID_ARGUMENT", "types must be a bounded list of event names or null"));
    const types = rawTypes == null ? null : [...new Set(rawTypes as string[])];
    const bounds = await this.#reader.query<EventBounds>("events.bounds");
    if (this.#closed || !this.#writable(connection)) return failWith(kspError("E_NOT_READY", "subscribing connection closed"));
    this.#bounds(bounds);
    const existing = this.#connections.get(connection);
    if ((existing?.subscriptions.size ?? 0) >= this.limits.maxSubscriptions) return failWith(kspError("E_TOO_MANY_REQUESTS", "max_subscriptions exceeded"));
    let cursor = bounds.head;
    if (typeof after === "string") {
      const seq = decodeEventCursor(after, this.#scope);
      if (seq === null || seq < bounds.floor - 1 || seq > bounds.head) {
        this.stats.expired += 1;
        return failWith(kspError("E_CURSOR_EXPIRED", "cursor is unavailable; subscribe with after:null before reading state"));
      }
      cursor = seq;
    }
    const subscription: Subscription = { id: randomUUID(), connection, types, cursor, admit, replayThrough: cursor < bounds.head ? bounds.head : null, active: false, ended: false, pumping: false, again: false, scheduled: null };
    this.#subscriptions.set(subscription.id, subscription);
    if (existing) existing.subscriptions.add(subscription);
    else {
      const close = () => this.dropConnection(connection);
      this.#connections.set(connection, { subscriptions: new Set([subscription]), close, drain: null });
      connection.socket.once("close", close);
    }
    if (this.#poll === null && this.limits.pollMs > 0) {
      this.#poll = setInterval(() => this.notify(), this.limits.pollMs);
      this.#poll.unref();
    }
    this.#record("ksp.event.subscribed", { connection: request.connectionId, subscription_id: subscription.id });
    // No read or notification can deliver until root confirms the response was queued.
    return { subscription_id: subscription.id, cursor: encodeEventCursor(cursor, this.#scope) };
  }
  /** Root calls this synchronously AFTER the successful subscribe response is queued. */
  activate(connection: Subscriber, subscriptionId: string): void {
    const subscription = this.#subscriptions.get(subscriptionId);
    if (!subscription || subscription.connection !== connection || subscription.active) return;
    subscription.active = true; this.#wake(subscription);
  }
  notify(): void { for (const subscription of this.#subscriptions.values()) this.#wake(subscription); }
  dropConnection(connection: Subscriber): void {
    for (const subscription of [...(this.#connections.get(connection)?.subscriptions ?? [])]) this.#end(subscription);
  }
  close(): void {
    this.#closed = true;
    for (const subscription of [...this.#subscriptions.values()]) this.#end(subscription);
  }
  #bounds(bounds: EventBounds): void {
    if (!Number.isSafeInteger(bounds.floor) || !Number.isSafeInteger(bounds.head) || bounds.floor < 1 || bounds.head < 0 || bounds.floor > bounds.head + 1) throw new EventDataError("invalid event read bounds");
  }
  #end(subscription: Subscription): void {
    if (subscription.ended) return;
    subscription.ended = true;
    if (subscription.scheduled) clearImmediate(subscription.scheduled);
    subscription.scheduled = null;
    this.#subscriptions.delete(subscription.id);
    const connection = subscription.connection, state = this.#connections.get(connection);
    state?.subscriptions.delete(subscription);
    if (state?.subscriptions.size === 0) {
      connection.socket.off("close", state.close);
      if (state.drain) connection.socket.off("drain", state.drain);
      this.#connections.delete(connection);
    }
    if (this.size === 0 && this.#poll) { clearInterval(this.#poll); this.#poll = null; }
  }
  #pressure(connection: Subscriber): boolean { return connection.socket.writableLength >= this.limits.socketSendBudget; }
  #drain(connection: Subscriber): void {
    const state = this.#connections.get(connection);
    if (!state || state.drain) return;
    state.drain = () => {
      state.drain = null;
      for (const subscription of state.subscriptions) this.#wake(subscription);
    };
    connection.socket.once("drain", state.drain);
  }
  #wake(subscription: Subscription): void {
    if (!subscription.active || subscription.ended) return;
    if (subscription.pumping) { subscription.again = true; return; }
    if (subscription.scheduled) return;
    // One page per turn: sustained appends cannot starve control traffic or another viewer.
    subscription.scheduled = setImmediate(() => {
      subscription.scheduled = null; subscription.pumping = true; subscription.again = false;
      void this.#pump(subscription).catch((error: unknown) => {
        if (error instanceof EventDataError) { this.#overrun(subscription, "invalid_event_data"); return; }
        this.stats.readFailures += 1;
        this.#record("ksp.event.read_failed", { subscription_id: subscription.id });
      }).finally(() => {
        subscription.pumping = false;
        if (subscription.again) this.#wake(subscription);
      });
    });
  }
  async #pump(subscription: Subscription): Promise<void> {
    const connection = subscription.connection;
    if (subscription.ended) return;
    if (!this.#writable(connection)) { this.dropConnection(connection); return; }
    const page = await this.#reader.query<EventPage>("events.after", {
      after: subscription.cursor, types: subscription.types, limit: this.limits.pageSize, pendingLimit: this.limits.eventQueueMax + 1,
    });
    if (subscription.ended) return;
    this.#bounds(page);
    if (subscription.cursor < page.floor - 1 || subscription.cursor > page.head) { this.#overrun(subscription, "retention"); return; }
    if (!Array.isArray(page.events) || page.events.length > this.limits.pageSize || !Number.isSafeInteger(page.pending) || page.pending < 0) throw new EventDataError("invalid event page");
    // History already durable when a resume starts is streamed from disk one page
    // per turn, not retained in a live viewer queue. Applying the live queue bound
    // to that same history would overrun forever from an unchanged resume_after.
    if (subscription.replayThrough === null && page.pending > this.limits.eventQueueMax) { this.#overrun(subscription, "event_queue_max"); return; }
    const pendingCap = this.limits.eventQueueMax + 1;
    if (page.pending > pendingCap || page.pending < Math.min(page.events.length, pendingCap) ||
        (page.events.length < this.limits.pageSize && page.pending !== Math.min(page.events.length, pendingCap))) throw new EventDataError("inconsistent event page");
    if (this.#pressure(connection)) { this.#drain(connection); return; }
    let previous = subscription.cursor;
    for (const row of page.events) {
      if (!Number.isSafeInteger(row.seq) || row.seq <= previous || row.seq > page.head || row.seq < page.floor || (subscription.types !== null && !subscription.types.includes(row.type))) throw new EventDataError("invalid event row order or filter");
      previous = row.seq;
    }
    const admitted = subscription.admit === null ? null : await subscription.admit(page.events);
    if (subscription.ended) return;
    for (const row of page.events) {
      if (subscription.ended) return;
      if (subscription.replayThrough !== null && row.seq > subscription.replayThrough) {
        // Re-read beyond the fixed cut before admitting live tail, so its matching
        // backlog is evaluated independently without skipping a subscribed row.
        subscription.cursor = subscription.replayThrough;
        subscription.replayThrough = null;
        subscription.again = true;
        return;
      }
      if (admitted !== null && !admitted.has(row.seq)) { subscription.cursor = row.seq; continue; }
      if (!this.#writable(connection)) { this.dropConnection(connection); return; }
      if (this.#pressure(connection)) { this.#drain(connection); return; }
      let payload: unknown, occurredAt: string;
      try { payload = JSON.parse(row.payload_json) as unknown; occurredAt = new Date(row.occurred_at).toISOString(); }
      catch { throw new EventDataError("invalid durable event content"); }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EventDataError("event payload must be an object");
      const body = { subscription_id: subscription.id, cursor: encodeEventCursor(row.seq, this.#scope), type: row.type,
        aggregate_type: row.aggregate_type, aggregate_id: row.aggregate_id, occurred_at: occurredAt, schema_version: row.schema_version, payload };
      if (!connection.sendEvent("event", body)) {
        if (this.#writable(connection)) this.#overrun(subscription, "send_refused");
        else this.#end(subscription);
        return;
      }
      subscription.cursor = row.seq; this.stats.delivered += 1;
    }
    // An underfull filtered page has scanned through this read snapshot's head.
    if (page.events.length < this.limits.pageSize) subscription.cursor = page.head;
    else subscription.again = true;
    if (subscription.replayThrough !== null && subscription.cursor >= subscription.replayThrough) subscription.replayThrough = null;
  }
  #overrun(subscription: Subscription, reason: string): void {
    const body = { subscription_id: subscription.id, resume_after: encodeEventCursor(subscription.cursor, this.#scope) };
    this.#end(subscription); this.stats.overruns += 1;
    subscription.connection.sendEvent("event.overrun", body);
    this.#record("ksp.stream.resync", { connection: subscription.connection.id, subscription_id: subscription.id, reason });
  }
}
