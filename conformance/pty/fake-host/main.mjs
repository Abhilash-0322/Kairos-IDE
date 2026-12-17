// Fault-injecting fake host (GATES.md section 6, KAI-006 SC4). It accepts the
// host command line plus --fault and --backend, starts the real candidate on
// an inner endpoint, and proxies M2 frames, injecting exactly one fault.
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BIN, BINARY, CONTROL, Reader, binary, control, frame, parseBinaryBody } from "../lib/codec.mjs";

const FAULTS = new Set(["drop-final-chunk", "reorder-resize", "leak-child", "ignore-pause", "hang-terminate"]);
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RING_BYTES = 2_097_152;
const BUDGET = 262_144;

const argv = process.argv.slice(2);
const take = (flag) => {
  const index = argv.indexOf(flag);
  if (index < 0) {
    return null;
  }
  const [, value] = argv.splice(index, 2);
  return value;
};
const fault = take("--fault");
const backend = take("--backend") ?? "node";
if (!FAULTS.has(fault)) {
  process.stderr.write(`fake-host: unknown fault ${fault}\n`);
  process.exit(12);
}
const outer = argv[argv.indexOf("--endpoint") + 1];
const inner = process.platform === "win32" ? `${outer}-inner` : join(dirname(outer), "inner.sock");
argv[argv.indexOf("--endpoint") + 1] = inner;

const command = backend === "rust"
  ? [join(REPO, "target/release", process.platform === "win32" ? "kairos-pty.exe" : "kairos-pty"), []]
  : [process.execPath, [join(REPO, "services/kairos-pty/dist/main.js")]];
const host = spawn(command[0], [...command[1], ...argv], { stdio: ["ignore", "inherit", "inherit"] });
host.on("exit", (code) => process.exit(code ?? 70));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => host.kill(signal));
}

const keyOf = (body) => `${body.session_id}/${body.runtime_epoch}`;
const leaked = [];

function proxy(driver) {
  const upstream = createConnection(inner);
  const fromDriver = new Reader();
  const fromHost = new Reader();
  const held = new Map();
  const lossless = new Map();
  const send = (bytes) => driver.write(bytes);
  driver.on("error", () => {});
  upstream.on("error", () => driver.destroy());
  driver.on("close", () => upstream.destroy());
  upstream.on("close", () => driver.destroy());

  driver.on("data", (chunk) => {
    for (const f of fromDriver.push(chunk)) {
      if (f.violation) {
        upstream.write(chunk);
        return;
      }
      const raw = frame(f.type, f.body);
      if (f.type === CONTROL) {
        const message = JSON.parse(f.body.toString("utf8"));
        if (fault === "hang-terminate" && message.kind === "req" && message.type === "pty.terminate") {
          send(control({ v: 1, kind: "res", id: message.id, type: message.type, ok: true, body: { state: "terminating" } }));
          continue;
        }
        if (fault === "leak-child" && message.kind === "req" && message.type === "pty.spawn") {
          const markArg = (message.body.argv ?? []).find((arg) => String(arg).startsWith("--kairos-mark="));
          if (markArg) {
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", markArg], { detached: true, stdio: "ignore" });
            child.unref();
            leaked.push(child.pid);
          }
        }
        if (fault === "ignore-pause" && message.kind === "req" && message.type === "stream.subscribe" && message.body.mode === "lossless") {
          lossless.set(keyOf(message.body), { acked: 0, inflight: [], queue: [], queued: 0 });
        }
        if (fault === "ignore-pause" && message.kind === "evt" && message.type === "stream.ack") {
          const state = lossless.get(keyOf(message.body));
          if (state) {
            state.acked = Math.max(state.acked, message.body.through_seq);
            state.inflight = state.inflight.filter((item) => item.seq > state.acked);
            flush(state);
            continue;
          }
        }
      }
      upstream.write(raw);
    }
  });

  function inflightBytes(state) {
    return state.inflight.reduce((sum, item) => sum + item.bytes.length, 0);
  }

  // ignore-pause: forward within the send budget; keep only ring_bytes of the rest, overwriting the oldest.
  function flush(state) {
    while (state.queue.length > 0 && inflightBytes(state) < BUDGET) {
      const item = state.queue.shift();
      state.queued -= item.bytes.length;
      state.inflight.push(item);
      send(item.bytes);
    }
  }

  upstream.on("data", (chunk) => {
    for (const f of fromHost.push(chunk)) {
      if (f.violation) {
        send(chunk);
        return;
      }
      const raw = frame(f.type, f.body);
      if (f.type === BINARY) {
        const b = parseBinaryBody(f.body);
        const key = `${b.sessionId}/${b.epoch}`;
        if (b.binType === BIN.output && fault === "drop-final-chunk") {
          const previous = held.get(key);
          held.set(key, { seq: b.position, bytes: raw });
          if (previous) {
            send(previous.bytes);
          }
          continue;
        }
        if (b.binType === BIN.output && fault === "reorder-resize" && held.has(key)) {
          const resize = held.get(key);
          held.delete(key);
          send(binary({ binType: BIN.output, sessionId: b.sessionId, epoch: b.epoch, position: resize.body.seq, payload: b.payload }));
          send(control({ v: 1, kind: "evt", type: "stream.resize", body: { ...resize.body, seq: b.position } }));
          continue;
        }
        if (b.binType === BIN.output && fault === "ignore-pause" && lossless.has(key)) {
          const state = lossless.get(key);
          upstream.write(control({ v: 1, kind: "evt", type: "stream.ack", body: { session_id: b.sessionId, runtime_epoch: b.epoch, through_seq: b.position } }));
          state.queue.push({ seq: b.position, bytes: raw });
          state.queued += raw.length;
          while (state.queued > RING_BYTES) {
            state.queued -= state.queue.shift().bytes.length;
          }
          flush(state);
          continue;
        }
        send(raw);
        continue;
      }
      const message = JSON.parse(f.body.toString("utf8"));
      const body = message.body;
      if (message.kind === "evt" && message.type === "stream.exit" && fault === "drop-final-chunk") {
        const previous = held.get(keyOf(body));
        held.delete(keyOf(body));
        if (previous) {
          // Drop the final chunk and renumber, so no seq gap gives it away.
          send(control({ ...message, body: { ...body, seq: previous.seq, exit: { ...body.exit, final_seq: previous.seq } } }));
          continue;
        }
      }
      if (message.kind === "evt" && message.type === "stream.resize" && fault === "drop-final-chunk") {
        const previous = held.get(keyOf(body));
        held.delete(keyOf(body));
        if (previous) {
          send(previous.bytes);
        }
      }
      if (message.kind === "evt" && message.type === "stream.resize" && fault === "reorder-resize") {
        held.set(keyOf(body), { body });
        continue;
      }
      if (message.kind === "evt" && message.type === "stream.exit" && fault === "reorder-resize" && held.has(keyOf(body))) {
        send(control({ v: 1, kind: "evt", type: "stream.resize", body: held.get(keyOf(body)).body }));
        held.delete(keyOf(body));
      }
      if (message.kind === "evt" && message.type === "flow.state" && fault === "ignore-pause") {
        continue;
      }
      send(raw);
    }
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (let i = 0; ; i += 1) {
  const ok = await new Promise((resolve) => {
    const probe = createConnection(inner);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (ok) {
    break;
  }
  if (i > 500) {
    process.stderr.write("fake-host: backend never served\n");
    process.exit(70);
  }
  await wait(20);
}
createServer(proxy).listen(outer);
