import { createHash, type Hash } from "node:crypto";
import { SchemaRegistry } from "@kairos/ksp/pty";
import { BIN, encodeBinary, lostError, type Binary, type HostConnection, type HostError } from "./host-link.js";

export const MAX_SNAPSHOT_BYTES = 8_388_608;
const MAX_CHUNKS = 256;
const MAX_FLIGHTS = 256;
const CAPTURE_TIMEOUT_MS = 15_000;
const schemas = new SchemaRegistry();

export type SnapshotKey = { session_id: string; runtime_epoch: number };
export type CapturedSnapshot = { snapshot: Record<string, unknown>; frames: readonly Buffer[] };

export class SnapshotFailure extends Error {
  readonly error: HostError;
  constructor(error: HostError) {
    super(error.message);
    this.error = error;
  }
}

type Flight = {
  key: SnapshotKey;
  host: HostConnection;
  owner: object | undefined;
  maxBytes: number;
  frames: Buffer[];
  bytes: number;
  hash: Hash;
  metadata: Record<string, unknown> | undefined;
  onMetadata: ((metadata: Record<string, unknown>) => void) | undefined;
  settled: boolean;
  cancelTimer: () => void;
  resolve(value: CapturedSnapshot): void;
  reject(error: SnapshotFailure): void;
};

const keyOf = (key: SnapshotKey): string => `${key.session_id}/${key.runtime_epoch}`;
const malformed = (message: string): HostError => ({ code: "E_SNAPSHOT_UNFAITHFUL", message, retryable: false, details: { reason: "engine_error" } });
const integer = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/** Collects one host snapshot before exposing any bytes to a requesting client.
 * The caller sends its response before flushing these frames, then its held tail.
 * Failed/cancelled flights remain fenced until host reconnect: chunk frames have
 * no snapshot ID, so otherwise late bytes could enter a subsequent same-key call.
 */
export class SnapshotBridge {
  private readonly flights = new Map<string, Flight>();
  private readonly observedHosts = new WeakSet<HostConnection>();
  private readonly currentHost: () => HostConnection | null;
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;

  constructor(options: {
    currentHost: () => HostConnection | null;
    /** Clock seam for deterministic timeout tests; production uses the host RPC bound. */
    schedule?: (callback: () => void, delayMs: number) => () => void;
  }) {
    this.currentHost = options.currentHost;
    this.schedule = options.schedule ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });
  }

  capture(key: SnapshotKey, maxBytes = MAX_SNAPSHOT_BYTES, owner?: object, onMetadata?: (metadata: Record<string, unknown>) => void): Promise<CapturedSnapshot> {
    if (!integer(maxBytes, 1, MAX_SNAPSHOT_BYTES) || !integer(key.runtime_epoch, 1, 0xffff_ffff) ||
      schemas.validate("common.schema.json#/$defs/Key", key) !== null) {
      return Promise.reject(new SnapshotFailure({ code: "E_INVALID_ARGUMENT", message: "invalid snapshot key or byte limit", retryable: false }));
    }
    const host = this.currentHost();
    if (!host || host.isClosed()) {
      return Promise.reject(new SnapshotFailure(lostError("snapshot host unavailable")));
    }
    const existing = this.flights.get(keyOf(key));
    if (existing?.host === host) {
      return Promise.reject(new SnapshotFailure(existing.settled ? lostError("snapshot requires host reconnect after an incomplete capture") :
        { code: "E_TOO_MANY_REQUESTS", message: "snapshot already in flight for session", retryable: true }));
    }
    if (existing) {
      this.fail(existing, lostError("snapshot host changed"));
      this.flights.delete(keyOf(key));
    }
    if (this.flights.size >= MAX_FLIGHTS) {
      return Promise.reject(new SnapshotFailure({ code: "E_TOO_MANY_REQUESTS", message: "snapshot flight inventory full", retryable: true }));
    }
    let resolve!: Flight["resolve"];
    let reject!: Flight["reject"];
    const result = new Promise<CapturedSnapshot>((yes, no) => { resolve = yes; reject = no; });
    const flight: Flight = {
      key: { ...key }, host, owner, maxBytes, frames: [], bytes: 0, hash: createHash("sha256"), metadata: undefined, onMetadata,
      settled: false, cancelTimer: () => {}, resolve, reject,
    };
    // Reserve before request: its response and chunks can share one decoder turn.
    this.flights.set(keyOf(key), flight);
    flight.cancelTimer = this.schedule(() => this.fail(flight, lostError("snapshot capture timed out")), CAPTURE_TIMEOUT_MS);
    if (!this.observedHosts.has(host)) {
      this.observedHosts.add(host);
      void host.closed.then(() => this.abortHost(host));
    }
    void this.request(flight);
    return result;
  }

  /** Supply the originating host handle when available, never a client identity. */
  accept(binary: Binary, sourceHost?: HostConnection): boolean {
    if (binary.bin_type !== BIN.snapshotChunk) return false;
    const flight = this.flights.get(keyOf(binary));
    if (!flight || flight.settled || (sourceHost && sourceHost !== flight.host)) return true;
    if (this.currentHost() !== flight.host || flight.host.isClosed()) {
      this.fail(flight, lostError("snapshot host changed"));
      return true;
    }
    if (binary.bin_flags !== 0 || binary.lease_gen !== 0 || binary.position !== flight.frames.length ||
      binary.payload.length === 0 || binary.payload.length > 262_144 ||
      flight.frames.length >= MAX_CHUNKS || flight.bytes + binary.payload.length > flight.maxBytes) {
      this.fail(flight, malformed("invalid snapshot chunk order or bounds"));
      return true;
    }
    // encodeBinary copies away from the host decoder's coalesced input buffer.
    flight.frames.push(encodeBinary(binary));
    flight.bytes += binary.payload.length;
    flight.hash.update(binary.payload);
    this.finish(flight);
    return true;
  }

  abortOwner(owner: object): void {
    for (const flight of this.flights.values()) {
      if (flight.owner === owner) this.fail(flight, lostError("snapshot requester closed"));
    }
  }

  abortHost(host: HostConnection): void {
    for (const [key, flight] of this.flights) {
      if (flight.host !== host) continue;
      this.fail(flight, lostError("snapshot host connection closed"), false);
      this.flights.delete(key);
    }
  }

  private async request(flight: Flight): Promise<void> {
    try {
      const response = await flight.host.request("stream.snapshot", { ...flight.key, max_bytes: flight.maxBytes, wait_ms: 100 }, CAPTURE_TIMEOUT_MS);
      if (flight.settled) return;
      if (this.currentHost() !== flight.host || flight.host.isClosed()) {
        this.fail(flight, lostError("snapshot host changed"));
        return;
      }
      if (!response.ok) {
        const hadChunks = flight.frames.length !== 0;
        const cleanRefusal = !hadChunks && response.error.details?.["transport"] !== true;
        this.fail(flight, response.error, !cleanRefusal);
        // A clean RPC refusal with no chunk bytes has no outstanding payload.
        if (cleanRefusal) this.flights.delete(keyOf(flight.key));
        return;
      }
      const metadata = response.body["snapshot"];
      if (!this.validMetadata(metadata, flight)) {
        this.fail(flight, malformed("invalid snapshot metadata"));
        return;
      }
      flight.metadata = metadata;
      // Start the tail subscription from metadata.seq before exposing/restoring
      // snapshot bytes. Do not await it here: payload collection has its own bound.
      flight.onMetadata?.(metadata);
      flight.onMetadata = undefined;
      this.finish(flight);
    } catch {
      this.fail(flight, lostError("snapshot host request failed"));
    }
  }

  private validMetadata(value: unknown, flight: Flight): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || schemas.validate("common.schema.json#/$defs/SnapshotMeta", value) !== null) return false;
    const meta = value as Record<string, unknown>;
    return meta["session_id"] === flight.key.session_id && meta["runtime_epoch"] === flight.key.runtime_epoch &&
      integer(meta["seq"], 0, Number.MAX_SAFE_INTEGER) && integer(meta["cols"], 1, 500) && integer(meta["rows"], 1, 200) &&
      integer(meta["bytes"], 0, flight.maxBytes) && integer(meta["chunks"], 0, MAX_CHUNKS) &&
      (meta["bytes"] === 0 ? meta["chunks"] === 0 : (meta["chunks"] as number) > 0) &&
      typeof meta["sha256"] === "string" && /^[0-9a-f]{64}$/.test(meta["sha256"]) &&
      typeof meta["snapshot_id"] === "string" && meta["snapshot_id"].length > 0 && meta["snapshot_id"].length <= 256 &&
      integer(meta["scrollback_rows"], 0, Number.MAX_SAFE_INTEGER) && integer(meta["scrollback_dropped_rows"], 0, Number.MAX_SAFE_INTEGER) &&
      integer(meta["carry_bytes"], 0, Number.MAX_SAFE_INTEGER);
  }

  private finish(flight: Flight): void {
    const meta = flight.metadata;
    if (!meta || flight.settled) return;
    const count = meta["chunks"] as number;
    const bytes = meta["bytes"] as number;
    if (flight.frames.length > count || flight.bytes > bytes ||
      (flight.frames.length === count && flight.bytes !== bytes) ||
      (flight.bytes === bytes && flight.frames.length !== count)) {
      this.fail(flight, malformed("snapshot byte or chunk count mismatch"));
      return;
    }
    if (flight.frames.length !== count) return;
    if (flight.hash.digest("hex") !== meta["sha256"]) {
      this.fail(flight, malformed("snapshot checksum mismatch"));
      return;
    }
    flight.settled = true;
    flight.cancelTimer();
    this.flights.delete(keyOf(flight.key));
    flight.owner = undefined;
    flight.onMetadata = undefined;
    flight.resolve({ snapshot: meta, frames: flight.frames });
  }

  private fail(flight: Flight, error: HostError, resetTransport = true): void {
    if (flight.settled) return;
    flight.settled = true;
    flight.cancelTimer();
    flight.frames = [];
    flight.metadata = undefined;
    flight.onMetadata = undefined;
    flight.owner = undefined;
    flight.reject(new SnapshotFailure(error));
    // This closes only our controller transport. The host process and its PTYs
    // remain owned/running; normal daemon reconnect resets the ambiguous stream.
    if (resetTransport && !flight.host.isClosed()) flight.host.close();
  }
}
