// A minimal RFC 6455 server for the mock gateway: binary and close frames,
// ping and pong, no extensions, no fragmentation on send. Test and dev use
// only; lane A2 owns the real gateway's WebSocket server.
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Completes an HTTP upgrade. `select(protocols)` returns the subprotocol to
 * accept, or null to refuse with 403. Returns a socket wrapper or null.
 */
export function acceptUpgrade(req, socket, select) {
  const key = req.headers["sec-websocket-key"];
  const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return null;
  }
  const chosen = select(protocols);
  if (chosen === null) {
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    return null;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${chosen}\r\n\r\n`);
  return new WsConnection(socket);
}

export class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.onBinary = () => {};
    this.onText = () => {};
    this.onClose = () => {};
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.receive(chunk));
    socket.on("close", () => this.finish(1006));
    socket.on("error", () => this.finish(1006));
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; length = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + length) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(offset + maskBytes, offset + maskBytes + length));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      this.buffer = this.buffer.subarray(offset + maskBytes + length);
      if (opcode === 0x2) this.onBinary(new Uint8Array(payload));
      else if (opcode === 0x1) this.onText(payload.toString("utf8"));
      else if (opcode === 0x8) { const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005; this.close(code === 1005 ? 1000 : code); return; }
      else if (opcode === 0x9) this.frame(0xa, payload);
    }
  }

  frame(opcode, payload) {
    if (this.closed) return;
    const length = payload.length;
    const header = length < 126 ? Buffer.from([0x80 | opcode, length])
      : length < 65_536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(length), 2); return h; })();
    this.socket.write(Buffer.concat([header, Buffer.from(payload)]));
  }

  send(bytes) { this.frame(0x2, Buffer.from(bytes)); }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.frame(0x8, body);
    this.socket.end();
    this.finish(code);
  }

  /** Drops the TCP connection without a close frame, as a sleeping Mac would look. */
  drop() { this.socket.destroy(); this.finish(1006); }

  finish(code) {
    if (this.closed) return;
    this.closed = true;
    this.onClose(code);
  }
}
