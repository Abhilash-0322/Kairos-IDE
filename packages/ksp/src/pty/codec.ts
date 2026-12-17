// M2 section 4: frames, binary bodies, and their validation rules, over plain
// `Uint8Array`s. This is the one codec implementation. It uses no Node
// built-ins, so the webview client (M13 section 9.3) runs the same bytes as the
// Node host and kairosd; ./frame.ts gives Node callers the same API on `Buffer`s.
// All integers are big-endian. Terminal bytes are opaque and never decoded.
import { LIMITS } from "./limits.js";

export const FRAME_HEADER = 8;
export const BIN_HEADER = 36;
export const FRAME_CONTROL = 0x01;
export const FRAME_BINARY = 0x02;

export const BIN = Object.freeze({
  output: 0x01,
  input: 0x02,
  snapshot_chunk: 0x03,
  model_feed: 0x04,
  model_reply: 0x05,
});
export type BinType = (typeof BIN)[keyof typeof BIN];
export const BIN_FLAG_REPLAY = 0x01;

export class FrameError extends Error {
  readonly code = "E_FRAME";
}

/** A frame's type and body. `B` is the byte type; Node callers see `Buffer` (./frame.ts). */
export type RawFrame<B extends Uint8Array = Uint8Array> = { frameType: number; body: B };

export type BinaryFrame<B extends Uint8Array = Uint8Array> = {
  binType: number;
  flags: number;
  sessionId: string;
  runtimeEpoch: number;
  position: number;
  leaseGen: number;
  payload: B;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
const U32_MAX = 0xffff_ffff;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Refuses what `Buffer#writeUInt32BE` refuses, so both byte types reject the same values instead of wrapping. */
function u32(value: number, name: string): number {
  const number = +value;
  if (number < 0 || number > U32_MAX) {
    throw new RangeError(`${name} must be >= 0 and <= ${U32_MAX}; received ${String(value)}`);
  }
  return number;
}

/** Refuses what `Buffer#writeBigUInt64BE(BigInt(value))` refuses. */
function u64(value: number, name: string): bigint {
  const big = BigInt(value); // Throws a RangeError for a non-integer, as before.
  if (big < 0n || big > U64_MAX) throw new RangeError(`${name} must be >= 0 and <= 2^64 - 1; received ${String(value)}`);
  return big;
}

export function uuidToBytes(uuid: string, target: Uint8Array, offset: number): void {
  if (!isUuid(uuid)) {
    throw new FrameError(`not a canonical lowercase UUID: ${uuid}`);
  }
  const hex = uuid.replaceAll("-", "");
  for (let i = 0; i < 16; i += 1) target[offset + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
}

export function bytesToUuid(source: Uint8Array, offset: number): string {
  let hex = "";
  for (let i = offset; i < offset + 16; i += 1) hex += HEX[source[i] ?? 0];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Joins byte arrays into one new array. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function encodeControl(message: unknown): Uint8Array {
  const body = utf8.encode(JSON.stringify(message));
  const out = new Uint8Array(FRAME_HEADER + body.length);
  view(out).setUint32(0, body.length);
  out[4] = FRAME_CONTROL;
  out.set(body, FRAME_HEADER);
  return out;
}

/** Encodes header and binary header; the payload is appended without a copy by the caller when possible. */
export function encodeBinaryParts(frame: Omit<BinaryFrame, "payload">, payloadLength: number): Uint8Array {
  return writeBinaryHead(new Uint8Array(FRAME_HEADER + BIN_HEADER), frame, payloadLength);
}

function writeBinaryHead(out: Uint8Array, frame: Omit<BinaryFrame, "payload">, payloadLength: number): Uint8Array {
  const data = view(out);
  data.setUint32(0, u32(BIN_HEADER + payloadLength, "body_length"));
  out[4] = FRAME_BINARY;
  out[FRAME_HEADER] = frame.binType;
  out[FRAME_HEADER + 1] = frame.flags;
  uuidToBytes(frame.sessionId, out, FRAME_HEADER + 4);
  data.setUint32(FRAME_HEADER + 20, u32(frame.runtimeEpoch, "runtime_epoch"));
  data.setBigUint64(FRAME_HEADER + 24, u64(frame.position, "position"));
  data.setUint32(FRAME_HEADER + 32, u32(frame.leaseGen, "lease_gen"));
  return out;
}

export function encodeBinary(frame: BinaryFrame): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER + BIN_HEADER + frame.payload.length);
  writeBinaryHead(out, frame, frame.payload.length);
  out.set(frame.payload, FRAME_HEADER + BIN_HEADER);
  return out;
}

/** Parses a binary body. Direction and per-type rules are checked by the receiver. The payload is a view into `body`. */
export function parseBinary<B extends Uint8Array>(body: B): BinaryFrame<B> {
  if (body.length < BIN_HEADER) {
    throw new FrameError(`binary body is ${body.length} bytes, shorter than its 36-byte header`);
  }
  if (body[2] !== 0 || body[3] !== 0) {
    throw new FrameError("binary reserved bytes are nonzero");
  }
  const data = view(body);
  const position = data.getBigUint64(24);
  if (position > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FrameError("binary position exceeds 2^53 - 1");
  }
  return {
    binType: body[0] as number,
    flags: body[1] as number,
    sessionId: bytesToUuid(body, 4),
    runtimeEpoch: data.getUint32(20),
    position: Number(position),
    leaseGen: data.getUint32(32),
    payload: body.subarray(BIN_HEADER) as B,
  };
}

/**
 * Checks the per-type rules of M2 section 4.5 for a binary frame a receiver got.
 * `allowed` lists the bin_types this receiver accepts from its peer.
 */
export function checkBinaryRules(frame: BinaryFrame, allowed: readonly number[]): void {
  if (!allowed.includes(frame.binType)) {
    throw new FrameError(`bin_type 0x${frame.binType.toString(16)} is unknown or travels the wrong direction`);
  }
  const allowedFlags = frame.binType === BIN.model_feed ? BIN_FLAG_REPLAY : 0;
  if ((frame.flags & ~allowedFlags) !== 0) {
    throw new FrameError(`bin_flags 0x${frame.flags.toString(16)} not allowed on bin_type 0x${frame.binType.toString(16)}`);
  }
  if (frame.binType !== BIN.input && frame.leaseGen !== 0) {
    throw new FrameError("lease_gen is nonzero off an input frame");
  }
  const limit = frame.binType === BIN.snapshot_chunk ? LIMITS.max_snapshot_chunk : LIMITS.max_output_chunk;
  if (frame.payload.length > limit) {
    throw new FrameError(`payload of ${frame.payload.length} bytes exceeds ${limit}`);
  }
}

/**
 * Incremental frame reader. Throws FrameError on any header violation; framing
 * cannot resynchronize. A body is a view into the pushed bytes, so when a whole
 * frame arrives in one chunk its body has the chunk's own type.
 */
export class FrameDecoder {
  private pending: Uint8Array = new Uint8Array(0);
  private readonly maxControl: number;
  private readonly maxBinary: number;

  constructor(maxControl: number = LIMITS.max_control_body, maxBinary: number = LIMITS.max_binary_body) {
    this.maxControl = maxControl;
    this.maxBinary = maxBinary;
  }

  push(chunk: Uint8Array): RawFrame[] {
    this.pending = this.pending.length === 0 ? chunk : concatBytes([this.pending, chunk]);
    const pending = this.pending;
    const data = view(pending);
    const frames: RawFrame[] = [];
    let offset = 0;
    while (pending.length - offset >= FRAME_HEADER) {
      const length = data.getUint32(offset);
      const frameType = pending[offset + 4] as number;
      if (frameType !== FRAME_CONTROL && frameType !== FRAME_BINARY) {
        throw new FrameError(`frame_type 0x${frameType.toString(16)} is unknown`);
      }
      if (pending[offset + 5] !== 0) {
        throw new FrameError("frame flags are nonzero");
      }
      if (data.getUint16(offset + 6) !== 0) {
        throw new FrameError("frame reserved bytes are nonzero");
      }
      const limit = frameType === FRAME_CONTROL ? this.maxControl : this.maxBinary;
      if (length > limit) {
        throw new FrameError(`body_length ${length} exceeds ${limit}`);
      }
      if (pending.length - offset - FRAME_HEADER < length) {
        break;
      }
      const start = offset + FRAME_HEADER;
      frames.push({ frameType, body: pending.subarray(start, start + length) });
      offset = start + length;
    }
    this.pending = offset === pending.length ? new Uint8Array(0) : pending.subarray(offset);
    return frames;
  }

  get buffered(): number {
    return this.pending.length;
  }
}

/** Decodes a control body as strict UTF-8 JSON. Returns undefined when it is not one JSON object. */
export function parseControlBody(body: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(strictUtf8.decode(body));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
