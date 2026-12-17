// Thin KSP test client (KAI-010). Speaks M2 section 4 framing to kairosd's
// KSP endpoint. It is a test rig, not the product client.
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

const HEADER = 8;
const CONTROL = 0x01;

export function encodeFrame(type, body) {
  const header = Buffer.alloc(HEADER);
  header.writeUInt32BE(body.length, 0);
  header.writeUInt8(type, 4);
  return Buffer.concat([header, body]);
}

export const encodeControl = (message) => encodeFrame(CONTROL, Buffer.from(JSON.stringify(message), "utf8"));

/** Reads the KSP token the way a same-user client would. */
export function readToken(support) {
  return readFileSync(join(support, "run", "ksp.token"), "utf8");
}

export function helloBody(token, overrides = {}) {
  return {
    protocol: { major: 1, minor: 0 },
    token,
    role: "cli",
    capabilities: [],
    client: { name: "kai-010-survival-client", version: "0.0.0" },
    ...overrides,
  };
}

/**
 * Connects and returns a small request/response client. `closed` resolves when
 * the daemon ends the connection; `events` collects every evt frame.
 */
export function connect(path, { timeoutMs = 5_000, onBinary } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const pending = new Map();
    const events = [];
    const binaries = [];
    let buffer = Buffer.alloc(0);
    let next = 1;
    let closedResolve;
    const closed = new Promise((r) => (closedResolve = r));
    socket.once("error", (error) => {
      reject(error);
      for (const { fail } of pending.values()) fail(error);
    });
    socket.on("close", () => {
      for (const { fail } of pending.values()) fail(Object.assign(new Error("connection closed"), { code: "ECLOSED" }));
      pending.clear();
      closedResolve();
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= HEADER) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < HEADER + length) break;
        const type = buffer.readUInt8(4);
        const body = buffer.subarray(HEADER, HEADER + length);
        buffer = buffer.subarray(HEADER + length);
        if (type !== CONTROL) {
          // M2 section 4.3 binary body: keep output frames for callers that read the stream.
          if (body.length >= 36) {
            const binary = {
              bin_type: body[0],
              session_id: body.subarray(4, 20).toString("hex"),
              runtime_epoch: body.readUInt32BE(20),
              position: Number(body.readBigUInt64BE(24)),
              payload: Buffer.from(body.subarray(36)),
            };
            if (onBinary) onBinary(binary);
            else binaries.push(binary);
          }
          continue;
        }
        const message = JSON.parse(body.toString("utf8"));
        if (message.kind === "res" && pending.has(message.id)) {
          const { done } = pending.get(message.id);
          pending.delete(message.id);
          done(message);
        } else if (message.kind === "evt") {
          events.push(message);
        }
      }
    });
    socket.once("connect", () => {
      const client = {
        socket,
        events,
        binaries,
        closed,
        /** Resolves with the whole response envelope, ok or not. */
        request(type, body = {}) {
          const id = String(next++);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              fail(new Error(`${type} timed out after ${timeoutMs} ms`));
            }, timeoutMs);
            pending.set(id, {
              done: (m) => (clearTimeout(timer), done(m)),
              fail: (e) => (clearTimeout(timer), fail(e)),
            });
            socket.write(encodeControl({ v: 1, kind: "req", id, type, body }));
          });
        },
        writeRaw(bytes) {
          socket.write(bytes);
        },
        close() {
          socket.destroy();
        },
      };
      resolve(client);
    });
  });
}

/** Polls until the endpoint accepts a hello, or the deadline passes. */
export async function waitForReady(path, token, { deadlineMs = 5_000, intervalMs = 25, onAttempt } = {}) {
  const start = performance.now();
  let attempt = 0;
  const observe = (entry) => {
    try { onAttempt?.({ attempt, ...entry }); } catch { /* Evidence cannot change readiness behavior. */ }
  };
  for (;;) {
    attempt += 1;
    try {
      const client = await connect(path, { timeoutMs: 1_000 });
      const res = await client.request("hello", helloBody(token));
      observe({ phase: "ready.response", ok: res.ok === true, state: res.body?.daemon_state, code: res.error?.code });
      if (res.ok && res.body.daemon_state === "ready") {
        return { client, hello: res, elapsedMs: performance.now() - start };
      }
      client.close();
    } catch (error) {
      observe({ phase: "ready.error", code: error?.code });
      // Not listening yet.
    }
    if (performance.now() - start > deadlineMs) {
      throw new Error(`no ready kairosd at ${path} within ${deadlineMs} ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** An M2 `input` binary frame (section 4.3) for `terminal.input`. */
export function inputFrame({ session_id, runtime_epoch }, inputSeq, leaseGen, bytes) {
  const header = Buffer.alloc(36);
  header.writeUInt8(0x02, 0);
  Buffer.from(session_id.replace(/-/g, ""), "hex").copy(header, 4);
  header.writeUInt32BE(runtime_epoch, 20);
  header.writeBigUInt64BE(BigInt(inputSeq), 24);
  header.writeUInt32BE(leaseGen, 32);
  return encodeFrame(0x02, Buffer.concat([header, Buffer.from(bytes)]));
}
