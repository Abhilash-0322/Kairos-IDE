// M4-C1 frame fixtures: valid frames of both frame types, all three KSP
// bin_types, at boundary sizes 0 and max; and one invalid frame per M4
// section 4.4 frame row. kairosd's end-to-end test sends the daemon-side
// invalid ones and expects E_FRAME by connection.error, then a close.
import { BIN, BIN_HEADER, FRAME_BINARY, FRAME_CONTROL, FRAME_HEADER, encodeBinary, encodeControl, type BinaryFrame } from "./frame.js";
import { KSP_LIMITS, SENT_LIMITS } from "./version.js";

export type ValidFrame = { name: string; bytes: Buffer };
export type InvalidFrame = { name: string; row: string; receiver: "daemon" | "client"; bytes: Buffer };

const KEY = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195";
const base = (fields: Partial<BinaryFrame> & { binType: number }): BinaryFrame => ({
  flags: 0,
  sessionId: KEY,
  runtimeEpoch: 1,
  position: 1,
  leaseGen: 0,
  payload: Buffer.alloc(0),
  ...fields,
});

/** A control frame whose body is exactly `size` bytes of one JSON object. */
function controlOfSize(size: number): Buffer {
  const shell = JSON.stringify({ v: 1, kind: "evt", type: "x.pad", body: { pad: "" } });
  const pad = "p".repeat(size - Buffer.byteLength(shell));
  const bytes = encodeControl({ v: 1, kind: "evt", type: "x.pad", body: { pad } });
  if (bytes.length !== FRAME_HEADER + size) throw new Error("control fixture size is wrong");
  return bytes;
}

function rawHeader(bodyLength: number, frameType: number, flags = 0, reserved = 0): Buffer {
  const head = Buffer.alloc(FRAME_HEADER);
  head.writeUInt32BE(bodyLength, 0);
  head[4] = frameType;
  head[5] = flags;
  head.writeUInt16BE(reserved, 6);
  return head;
}

export function validFrames(): ValidFrame[] {
  return [
    { name: "control, small", bytes: encodeControl({ v: 1, kind: "req", id: "1", type: "hello", body: {} }) },
    { name: "control, body at max_control_body", bytes: controlOfSize(SENT_LIMITS.max_control_body) },
    { name: "output, payload 0", bytes: encodeBinary(base({ binType: BIN.output, position: 0 })) },
    { name: "output, payload max", bytes: encodeBinary(base({ binType: BIN.output, payload: Buffer.alloc(KSP_LIMITS.max_output_payload, 0x41) })) },
    { name: "input, payload 0", bytes: encodeBinary(base({ binType: BIN.input, leaseGen: 3 })) },
    { name: "input, payload at max_input_payload", bytes: encodeBinary(base({ binType: BIN.input, leaseGen: 3, payload: Buffer.alloc(KSP_LIMITS.max_input_payload, 0x7a) })) },
    { name: "snapshot_chunk, payload 0", bytes: encodeBinary(base({ binType: BIN.snapshot_chunk, position: 0 })) },
    { name: "snapshot_chunk, payload max (binary body at max_binary_body)", bytes: encodeBinary(base({ binType: BIN.snapshot_chunk, payload: Buffer.alloc(KSP_LIMITS.max_snapshot_chunk, 0xff) })) },
    { name: "input, position 2^53 - 1 and u32 epoch and lease", bytes: encodeBinary(base({ binType: BIN.input, position: Number.MAX_SAFE_INTEGER, runtimeEpoch: 0xffffffff, leaseGen: 0xffffffff, payload: Buffer.from([0xe6, 0xbc]) })) },
  ];
}

function withByte(bytes: Buffer, offset: number, value: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[offset] = value;
  return copy;
}

export function invalidFrames(): InvalidFrame[] {
  const input = encodeBinary(base({ binType: BIN.input, leaseGen: 1, payload: Buffer.from("x") }));
  const bin = FRAME_HEADER; // Offset of the binary header within a frame.
  const position = Buffer.from(input);
  position.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, bin + 24);
  const R1 = "Bad body_length, frame_type, flags, or reserved";
  const R5 = "bin_type 0x04 or 0x05, wrong direction, nonzero binary reserved or bin_flags, nonzero lease_gen off input, or an input payload over max_input_payload";
  return [
    { name: "control body_length max_control_body + 1", row: R1, receiver: "daemon", bytes: rawHeader(SENT_LIMITS.max_control_body + 1, FRAME_CONTROL) },
    { name: "binary body_length max_binary_body + 1", row: R1, receiver: "daemon", bytes: rawHeader(SENT_LIMITS.max_binary_body + 1, FRAME_BINARY) },
    { name: "frame_type 0x00", row: R1, receiver: "daemon", bytes: Buffer.concat([rawHeader(2, 0x00), Buffer.from("{}")]) },
    { name: "frame_type 0x03", row: R1, receiver: "daemon", bytes: Buffer.concat([rawHeader(2, 0x03), Buffer.from("{}")]) },
    { name: "frame flags nonzero", row: R1, receiver: "daemon", bytes: Buffer.concat([rawHeader(2, FRAME_CONTROL, 0x01), Buffer.from("{}")]) },
    { name: "frame reserved nonzero", row: R1, receiver: "daemon", bytes: Buffer.concat([rawHeader(2, FRAME_CONTROL, 0, 0x0100), Buffer.from("{}")]) },
    { name: "binary body shorter than its 36-byte header", row: R1, receiver: "daemon", bytes: Buffer.concat([rawHeader(BIN_HEADER - 1, FRAME_BINARY), Buffer.alloc(BIN_HEADER - 1)]) },
    { name: "bin_type 0x04 model_feed", row: R5, receiver: "daemon", bytes: withByte(input, bin, BIN.model_feed) },
    { name: "bin_type 0x05 model_reply", row: R5, receiver: "daemon", bytes: withByte(input, bin, BIN.model_reply) },
    { name: "bin_type 0x01 output sent by a client (wrong direction)", row: R5, receiver: "daemon", bytes: withByte(withByte(input, bin, BIN.output), bin + 35, 0) },
    { name: "bin_type 0x03 snapshot_chunk sent by a client (wrong direction)", row: R5, receiver: "daemon", bytes: withByte(withByte(input, bin, BIN.snapshot_chunk), bin + 35, 0) },
    { name: "bin_type 0x07 unknown", row: R5, receiver: "daemon", bytes: withByte(input, bin, 0x07) },
    { name: "binary reserved bytes nonzero", row: R5, receiver: "daemon", bytes: withByte(input, bin + 2, 0x01) },
    { name: "bin_flags replay bit on input", row: R5, receiver: "daemon", bytes: withByte(input, bin + 1, 0x01) },
    { name: "input payload max_input_payload + 1", row: R5, receiver: "daemon", bytes: encodeBinary(base({ binType: BIN.input, leaseGen: 1, payload: Buffer.alloc(KSP_LIMITS.max_input_payload + 1) })) },
    { name: "binary position over 2^53 - 1", row: R5, receiver: "daemon", bytes: position },
    { name: "output with nonzero lease_gen (to a client)", row: R5, receiver: "client", bytes: encodeBinary(base({ binType: BIN.output, leaseGen: 2 })) },
    { name: "input sent to a client (wrong direction)", row: R5, receiver: "client", bytes: input },
    { name: "output payload over 65,536 (to a client)", row: R5, receiver: "client", bytes: encodeBinary(base({ binType: BIN.output, payload: Buffer.alloc(KSP_LIMITS.max_output_payload + 1) })) },
  ];
}
