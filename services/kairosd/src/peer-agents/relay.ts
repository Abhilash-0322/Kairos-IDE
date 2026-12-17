// M21 section 8 (KAI-193 lane L5): the live terminal of a session another Mac runs. The desktop and
// the phone keep their one connection to this kairosd; this relay sends their terminal requests
// (session.attach, terminal.snapshot, terminal.resize, lease.acquire) to the owner over its PeerHandle
// (L2) as the same peer-callable rows, then carries the owner's output and snapshot frames
// (PeerHandle.onBinary) and terminal events (onPush) back to the local viewers of that session.
//
// Every local client reaches the owner through ONE connection (the peer link), and the owner fences,
// dedupes and acknowledges input per connection (M1 section 8). So this relay (R2 review, a3a03fb5):
// - keeps the local lease holder per session and refuses input from any other local client here
//   (E_LEASE_FENCED), because the owner only sees the link;
// - renumbers input into one upstream sequence per session and link, and maps the owner's
//   terminal.input_ack back to the client whose keystrokes it covers, in that client's numbering;
// - sends snapshot chunks only to the viewer whose attach or snapshot asked for them, and drops output
//   a viewer has already seen (a second local viewer re-attaches on the same link);
// - on link loss, refuses pending input with E_HOST_LOST and resyncs every viewer, so each client
//   attaches again (to the re-dialed link) instead of freezing.
// KSP has no detach or lease-release row, so the owner keeps its view and lease for the link until
// the link closes.
//
// A viewer's terminal.ack goes to the owner with PeerHandle.event when L2's handle offers it; without
// it the owner's client_window resyncs the view, and the client attaches again (M1 section 8).
import type { Socket } from "node:net";
import { sendToOwner, type OwnerRouter, type PeerHandleLike, type RelayFrame } from "./forward.js";

/** How the daemon hands frames and events to one local client connection. */
export interface TerminalSink {
  /** Sends one terminal frame (output or snapshot_chunk) to the client; false when it is gone. */
  binary(socket: Socket, frame: RelayFrame): boolean;
  event(socket: Socket, type: string, body: object): void;
}

/** The owner's terminal events a local client needs; terminal.input_ack is mapped to who typed. */
export const RELAYED_EVENTS = ["terminal.input_ack", "terminal.resized", "terminal.exit", "terminal.resync"] as const;

type Key = { session_id: string; runtime_epoch: number };
type Pending = { up: number; socket: Socket; local: number };
type Entry = {
  key: Key;
  hostId: string;
  /** The link the upstream numbering belongs to; a re-dialed link starts again at 1. */
  link: PeerHandleLike | null;
  /** Each viewer's last output position, so a re-attach on the shared link never repeats output. */
  viewers: Map<Socket, number>;
  /** Viewers whose attach or snapshot is in flight: snapshot chunks go only to them. */
  snapshotTo: Set<Socket>;
  /** The local client that holds the owner's lease (lease.acquire answered), and its generation. */
  holder: Socket | null;
  leaseGen: number | null;
  /** The last upstream input position sent on `link`, and the inputs the owner has not acked yet. */
  upSeq: number;
  pending: Pending[];
  /** Each local client's last input position (its own numbering), for duplicate discards. */
  localSeq: Map<Socket, number>;
  lastSeq: number;
};

const idOf = (sessionId: unknown, epoch: unknown): string | null =>
  typeof sessionId === "string" && Number.isSafeInteger(epoch) ? `${sessionId}:${epoch as number}` : null;

export class PeerTerminalRelay {
  readonly #router: OwnerRouter;
  readonly #trace: (event: string, detail: object) => void;
  #sink: TerminalSink | null = null;
  readonly #entries = new Map<string, Entry>();
  readonly #wired = new WeakSet<object>();

  constructor(router: OwnerRouter, trace: (event: string, detail: object) => void = () => {}) {
    this.#router = router;
    this.#trace = trace;
  }

  /** The daemon's frame and event writer; until it is set, terminal rows answer relay_unavailable. */
  use(sink: TerminalSink): this {
    this.#sink = sink;
    return this;
  }

  get active(): boolean {
    return this.#sink !== null;
  }

  /** Viewers of a relayed session (tests and traces). */
  viewers(key: Key): number {
    return this.#entries.get(`${key.session_id}:${key.runtime_epoch}`)?.viewers.size ?? 0;
  }

  #peer(hostId: string): PeerHandleLike | undefined {
    return this.#router.links.peers().find((p) => p.hostId === hostId);
  }

  #entry(id: string, key: Key, hostId: string): Entry {
    const existing = this.#entries.get(id);
    if (existing !== undefined) {
      existing.hostId = hostId;
      return existing;
    }
    const entry: Entry = { key, hostId, link: null, viewers: new Map(), snapshotTo: new Set(), holder: null, leaseGen: null, upSeq: 0, pending: [], localSeq: new Map(), lastSeq: 0 };
    this.#entries.set(id, entry);
    return entry;
  }

  /**
   * One terminal request for a session `hostId` runs. A viewer is registered before the request goes,
   * because the owner sends the attach's snapshot frames right after its response.
   */
  async request(type: string, socket: Socket, body: Record<string, unknown>, hostId: string): Promise<object> {
    const id = idOf(body["session_id"], body["runtime_epoch"]);
    const peer = this.#peer(hostId);
    if (peer !== undefined) this.#wire(peer);
    if (id === null) return sendToOwner(this.#router, hostId, type, body);
    const entry = this.#entry(id, { session_id: body["session_id"] as string, runtime_epoch: body["runtime_epoch"] as number }, hostId);
    const viewing = type === "session.attach" || type === "terminal.snapshot";
    const added = viewing && !entry.viewers.has(socket);
    if (viewing) {
      const after = body["after_seq"];
      if (added) entry.viewers.set(socket, typeof after === "number" ? after : 0);
      entry.snapshotTo.add(socket);
    }
    try {
      const answer = await sendToOwner(this.#router, hostId, type, body);
      if (type === "lease.acquire") {
        // Only an answered acquire makes this client the holder (R2 M2/M3).
        const gen = (answer as Record<string, unknown>)["lease_gen"];
        entry.holder = socket;
        entry.leaseGen = typeof gen === "number" ? gen : null;
      }
      return answer;
    } catch (error) {
      entry.snapshotTo.delete(socket);
      if (added) entry.viewers.delete(socket);
      this.#prune(id, entry);
      throw error;
    }
  }

  /** Keyboard input for a relayed session; false when the session is not relayed here. */
  input(socket: Socket, frame: { sessionId: string; runtimeEpoch: number; position: number; leaseGen: number; payload: Uint8Array }): boolean {
    const id = idOf(frame.sessionId, frame.runtimeEpoch);
    const entry = id === null ? undefined : this.#entries.get(id);
    if (entry === undefined || this.#sink === null) return false;
    const key = entry.key;
    const last = entry.localSeq.get(socket) ?? 0;
    if (frame.position <= last) {
      this.#sink.event(socket, "terminal.input_ack", { ...key, through_input_seq: last }); // a duplicate after a reconnect
      return true;
    }
    // R2 M3: the owner fences only the link, so the local holder is fenced here.
    if (entry.holder !== socket || (entry.leaseGen !== null && frame.leaseGen !== entry.leaseGen)) {
      this.#sink.event(socket, "terminal.input_ack", { ...key, through_input_seq: last, error: "E_LEASE_FENCED" });
      return true;
    }
    const peer = this.#peer(entry.hostId);
    if (peer?.input === undefined) {
      this.#sink.event(socket, "terminal.input_ack", { ...key, through_input_seq: last, error: "E_HOST_LOST" }); // refused, never dropped
      return true;
    }
    this.#wire(peer);
    if (entry.link !== peer) this.#relink(entry, peer);
    // R2 M1: one upstream numbering per session and link; the owner dedupes per connection.
    entry.upSeq += 1;
    entry.pending.push({ up: entry.upSeq, socket, local: frame.position });
    entry.localSeq.set(socket, frame.position);
    peer.input(key, entry.upSeq, frame.leaseGen, frame.payload);
    return true;
  }

  /** A viewer's terminal.ack for a relayed session; false when the session is not relayed here. */
  ack(socket: Socket, body: Record<string, unknown>): boolean {
    const id = idOf(body["session_id"], body["runtime_epoch"]);
    const entry = id === null ? undefined : this.#entries.get(id);
    if (entry === undefined || !entry.viewers.has(socket)) return false;
    this.#peer(entry.hostId)?.event?.("terminal.ack", body);
    return true;
  }

  /** A local client closed: it views and types nothing any more. */
  closed(socket: Socket): void {
    for (const [id, entry] of [...this.#entries]) {
      entry.viewers.delete(socket);
      entry.snapshotTo.delete(socket);
      entry.localSeq.delete(socket);
      entry.pending = entry.pending.filter((p) => p.socket !== socket);
      if (entry.holder === socket) {
        entry.holder = null;
        entry.leaseGen = null;
      }
      this.#prune(id, entry);
    }
  }

  #prune(id: string, entry: Entry): void {
    if (entry.viewers.size === 0 && entry.holder === null && entry.pending.length === 0) this.#entries.delete(id);
  }

  /** A new link to the owner: its numbering starts again, and input the old link carried is refused. */
  #relink(entry: Entry, peer: PeerHandleLike): void {
    this.#refusePending(entry, "E_HOST_LOST");
    entry.link = peer;
    entry.upSeq = 0;
  }

  #refusePending(entry: Entry, error: string): void {
    const sink = this.#sink;
    const bySocket = new Map<Socket, number>();
    for (const p of entry.pending) bySocket.set(p.socket, Math.min(bySocket.get(p.socket) ?? p.local, p.local));
    entry.pending = [];
    if (sink === null) return;
    for (const [socket, first] of bySocket) sink.event(socket, "terminal.input_ack", { ...entry.key, through_input_seq: first - 1, error });
  }

  /** The owner acked upstream input through `up`: each client hears about its own keystrokes only. */
  #inputAck(entry: Entry, body: Record<string, unknown>): void {
    const through = body["through_input_seq"];
    if (typeof through !== "number" || this.#sink === null) return;
    const covered = entry.pending.filter((p) => p.up <= through);
    entry.pending = entry.pending.filter((p) => p.up > through);
    const bySocket = new Map<Socket, number>();
    for (const p of covered) bySocket.set(p.socket, Math.max(bySocket.get(p.socket) ?? 0, p.local));
    const error = body["error"];
    for (const [socket, local] of bySocket) {
      this.#sink.event(socket, "terminal.input_ack", { ...entry.key, through_input_seq: local, ...(typeof error === "string" ? { error } : {}) });
    }
  }

  /** The link closed: refuse pending input, resync every viewer so it attaches again, drop the entries. */
  #linkClosed(peer: PeerHandleLike): void {
    for (const [id, entry] of [...this.#entries]) {
      if (entry.hostId !== peer.hostId || (entry.link !== null && entry.link !== peer)) continue;
      this.#refusePending(entry, "E_HOST_LOST");
      const sink = this.#sink;
      if (sink !== null) {
        for (const [socket, seen] of entry.viewers) {
          const at = Math.max(seen, entry.lastSeq);
          sink.event(socket, "terminal.resync", { ...entry.key, lost_from_seq: at, lost_through_seq: at, head_seq: at });
        }
      }
      this.#entries.delete(id);
      this.#trace("peer_agents.relay_link_closed", { host_id: peer.hostId, session: id, viewers: entry.viewers.size });
    }
  }

  /** Listens to one link's frames and terminal events once; a re-dialed link is a new handle. */
  #wire(peer: PeerHandleLike): void {
    if (this.#wired.has(peer)) return;
    this.#wired.add(peer);
    peer.onBinary?.((frame) => {
      const id = `${frame.sessionId}:${frame.runtimeEpoch}`;
      const entry = this.#entries.get(id);
      if (entry === undefined || entry.hostId !== peer.hostId || this.#sink === null) return;
      if (frame.kind === "snapshot_chunk") {
        for (const socket of [...entry.snapshotTo]) if (!this.#sink.binary(socket, frame)) this.closed(socket);
        return;
      }
      entry.snapshotTo.clear(); // the tail has started: the snapshot is complete
      entry.lastSeq = Math.max(entry.lastSeq, frame.position);
      for (const [socket, seen] of [...entry.viewers]) {
        if (frame.position <= seen) continue; // already delivered before a shared re-attach
        entry.viewers.set(socket, frame.position);
        if (!this.#sink.binary(socket, frame)) this.closed(socket);
      }
    });
    for (const type of RELAYED_EVENTS) {
      peer.onPush?.(type, (raw) => {
        const body = raw as Record<string, unknown>;
        const id = idOf(body["session_id"], body["runtime_epoch"]);
        const entry = id === null ? undefined : this.#entries.get(id);
        if (entry === undefined || entry.hostId !== peer.hostId || this.#sink === null) return;
        if (type === "terminal.input_ack") {
          this.#inputAck(entry, body);
          return;
        }
        for (const socket of [...entry.viewers.keys()]) this.#sink.event(socket, type, body);
        if (type === "terminal.exit") this.#trace("peer_agents.relay_exit", { host_id: peer.hostId, session: id });
      });
    }
    void peer.closed?.then(() => this.#linkClosed(peer), () => this.#linkClosed(peer));
  }
}
