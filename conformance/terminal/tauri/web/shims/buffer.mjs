// The slice of Node's Buffer that the KAI-007 job modules use: from() over
// base64, latin1, hex, utf8 strings and byte views, and toString() back.
// Electron gave the renderer Node's real Buffer; WKWebView has none.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function latin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}

export class Buffer extends Uint8Array {
  static from(value, encoding) {
    if (typeof value === "string") {
      switch (encoding ?? "utf8") {
        case "utf8":
        case "utf-8":
          return Buffer.of(encoder.encode(value));
        case "latin1":
        case "binary":
          return Buffer.of(Uint8Array.from(value, (c) => c.charCodeAt(0) & 0xff));
        case "base64":
          return Buffer.from(atob(value.replace(/[^A-Za-z0-9+/=]/g, "")), "latin1");
        case "hex": {
          const out = new Buffer(value.length >> 1);
          for (let i = 0; i < out.length; i++) out[i] = parseInt(value.substr(i * 2, 2), 16);
          return out;
        }
        default:
          throw new Error(`Buffer shim: unsupported encoding ${encoding}`);
      }
    }
    if (value instanceof ArrayBuffer) return Buffer.of(new Uint8Array(value));
    if (ArrayBuffer.isView(value)) return Buffer.of(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    if (Array.isArray(value)) return Buffer.of(Uint8Array.from(value));
    throw new Error("Buffer shim: unsupported source");
  }

  /** Copies a byte view into a new Buffer (Node's Buffer.of takes numbers; this one takes one view). */
  static of(bytes) {
    const out = new Buffer(bytes.length);
    out.set(bytes);
    return out;
  }

  static isBuffer(value) {
    return value instanceof Buffer;
  }

  toString(encoding) {
    switch (encoding ?? "utf8") {
      case "utf8":
      case "utf-8":
        return decoder.decode(this);
      case "latin1":
      case "binary":
        return latin1(this);
      case "base64":
        return btoa(latin1(this));
      case "hex":
        return Array.from(this, (b) => b.toString(16).padStart(2, "0")).join("");
      default:
        throw new Error(`Buffer shim: unsupported encoding ${encoding}`);
    }
  }
}
