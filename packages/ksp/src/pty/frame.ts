// M2 section 4 for Node callers: the codec in ./codec.ts with `Buffer` in and
// out, so the PTY host, kairosd, and the CLI keep their `Buffer` API. Every
// conversion is a zero-copy view; the bytes and rules are the codec's.
import * as codec from "./codec.js";

export {
  BIN,
  BIN_FLAG_REPLAY,
  BIN_HEADER,
  FRAME_BINARY,
  FRAME_CONTROL,
  FRAME_HEADER,
  FrameError,
  bytesToUuid,
  checkBinaryRules,
  isUuid,
  parseControlBody,
  uuidToBytes,
  type BinType,
} from "./codec.js";

export type RawFrame = codec.RawFrame<Buffer>;
export type BinaryFrame = codec.BinaryFrame<Buffer>;

/** The same bytes as a `Buffer`, without a copy. */
export function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodeControl(message: unknown): Buffer {
  return asBuffer(codec.encodeControl(message));
}

/** Encodes header and binary header; the payload is appended without a copy by the caller when possible. */
export function encodeBinaryParts(frame: Omit<BinaryFrame, "payload">, payloadLength: number): Buffer {
  return asBuffer(codec.encodeBinaryParts(frame, payloadLength));
}

export function encodeBinary(frame: codec.BinaryFrame): Buffer {
  return asBuffer(codec.encodeBinary(frame));
}

/** Parses a binary body. Direction and per-type rules are checked by the receiver. */
export function parseBinary(body: Uint8Array): BinaryFrame {
  const frame = codec.parseBinary(body) as codec.BinaryFrame as BinaryFrame;
  frame.payload = asBuffer(frame.payload);
  return frame;
}

/** Incremental frame reader. Throws FrameError on any header violation; framing cannot resynchronize. */
export class FrameDecoder extends codec.FrameDecoder {
  override push(chunk: Uint8Array): RawFrame[] {
    const frames = super.push(chunk) as RawFrame[];
    for (const frame of frames) frame.body = asBuffer(frame.body);
    return frames;
  }
}
