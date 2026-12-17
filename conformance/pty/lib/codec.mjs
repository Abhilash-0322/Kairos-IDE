// The suite's own M2 section 4 codec. It is written separately from
// packages/ksp on purpose: one codec bug must not hide on both sides.
export const HEADER = 8;
export const BIN_HEADER = 36;
export const CONTROL = 1;
export const BINARY = 2;
export const BIN = { output: 1, input: 2, snapshot_chunk: 3, model_feed: 4, model_reply: 5 };

export function uuidBytes(uuid) {
  const hex = uuid.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`bad uuid ${uuid}`);
  }
  return Buffer.from(hex, "hex");
}

export function uuidString(bytes) {
  const h = Buffer.from(bytes).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function frame(type, body, { flags = 0, reserved = 0, length } = {}) {
  const out = Buffer.alloc(HEADER + body.length);
  out.writeUInt32BE(length ?? body.length, 0);
  out[4] = type;
  out[5] = flags;
  out.writeUInt16BE(reserved, 6);
  body.copy(out, HEADER);
  return out;
}

export function control(message) {
  return frame(CONTROL, Buffer.from(JSON.stringify(message), "utf8"));
}

export function binaryBody({ binType, flags = 0, reserved = 0, sessionId, epoch, position, leaseGen = 0, payload = Buffer.alloc(0) }) {
  const body = Buffer.alloc(BIN_HEADER + payload.length);
  body[0] = binType;
  body[1] = flags;
  body.writeUInt16BE(reserved, 2);
  uuidBytes(sessionId).copy(body, 4);
  body.writeUInt32BE(epoch, 20);
  body.writeBigUInt64BE(BigInt(position), 24);
  body.writeUInt32BE(leaseGen, 32);
  payload.copy(body, BIN_HEADER);
  return body;
}

export function binary(fields) {
  return frame(BINARY, binaryBody(fields));
}

export function parseBinaryBody(body) {
  if (body.length < BIN_HEADER) {
    throw new Error(`binary body ${body.length} bytes is shorter than 36`);
  }
  return {
    binType: body[0],
    flags: body[1],
    reserved: body.readUInt16BE(2),
    sessionId: uuidString(body.subarray(4, 20)),
    epoch: body.readUInt32BE(20),
    position: Number(body.readBigUInt64BE(24)),
    leaseGen: body.readUInt32BE(32),
    payload: body.subarray(BIN_HEADER),
  };
}

/** Streaming reader; reports header violations instead of throwing. */
export class Reader {
  constructor(maxBody = 64 * 1024 * 1024) {
    this.buf = Buffer.alloc(0);
    this.maxBody = maxBody;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    let at = 0;
    while (this.buf.length - at >= HEADER) {
      const length = this.buf.readUInt32BE(at);
      const type = this.buf[at + 4];
      const flags = this.buf[at + 5];
      const reserved = this.buf.readUInt16BE(at + 6);
      if ((type !== CONTROL && type !== BINARY) || flags !== 0 || reserved !== 0 || length > this.maxBody) {
        frames.push({ violation: `bad frame header type=${type} flags=${flags} reserved=${reserved} length=${length}` });
        this.buf = Buffer.alloc(0);
        return frames;
      }
      if (this.buf.length - at - HEADER < length) {
        break;
      }
      frames.push({ type, body: this.buf.subarray(at + HEADER, at + HEADER + length) });
      at += HEADER + length;
    }
    this.buf = at === this.buf.length ? Buffer.alloc(0) : this.buf.subarray(at);
    return frames;
  }
}
