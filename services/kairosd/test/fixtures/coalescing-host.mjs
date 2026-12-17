#!/usr/bin/env node
// A fake M2 pty/v1 host for one kairosd test (KAI-012 review of e4296ab). It
// speaks just enough of M2 for create, attach, lease, and input. Its one
// fault: after it refuses an input frame whose payload starts with "REFUSE"
// (E_INPUT_WINDOW), it reports none of the gap refusals it owes for the frames
// sent after it, as a host that coalesced them would. M2 section 7.4 forbids
// that; kairosd must still not stall.
// Args, as kairosd's dev spawn passes them: --endpoint <sock> --token-file <file> ...
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { fixtureArg, fixtureEndpoint } from "./fixture-args.mjs";
import { createServer } from "node:net";

import { BIN, FRAME_BINARY, FRAME_CONTROL, FrameDecoder, encodeControl, parseBinary } from "@kairos/ksp/pty";

const arg = (flag) => fixtureArg(flag);
const endpoint = fixtureEndpoint();
const token = readFileSync(arg("--token-file"), "utf8").trim();
const instance = randomUUID();
const sessions = new Map();
let highestEpoch = 0;
const keyOf = (b) => `${b.session_id}/${b.runtime_epoch}`;
const summary = (s) => ({ session_id: s.session_id, runtime_epoch: s.runtime_epoch, cols: s.cols, rows: s.rows, state: s.state, pid: process.pid, started_at: s.started_at, lease_gen: s.lease_gen, last_input_seq: s.last_input_seq, head_seq: 0, oldest_seq: 1, model_applied_seq: null, fidelity: "none", reads_paused: false, exit: null });

function handle(type, body) {
  switch (type) {
    case "host.hello":
      if (body.token !== token) return { error: { code: "E_AUTH", message: "token refused", retryable: false } };
      highestEpoch = Math.max(highestEpoch, body.controller_epoch);
      return { body: { protocol: { major: 1, minor: 0 }, host_instance_id: instance, host: { impl: "fake-coalescing", version: "0", pid: process.pid, started_at: new Date().toISOString(), build: "test" }, capabilities: [], limits: { input_window: 1_048_576 }, highest_controller_epoch: highestEpoch, model_state: "disabled" } };
    case "session.list":
      return { body: { host_instance_id: instance, sessions: [...sessions.values()].map(summary) } };
    case "pty.spawn": {
      const s = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, cols: body.cols, rows: body.rows, state: "running", started_at: new Date().toISOString(), lease_gen: body.lease_gen, last_input_seq: 0, swallowing: false };
      sessions.set(keyOf(body), s);
      return { body: { created: true, state: "running", pid: process.pid, started_at: s.started_at } };
    }
    case "lease.set": {
      const s = sessions.get(keyOf(body));
      if (s) s.lease_gen = body.lease_gen;
      return { body: {} };
    }
    case "stream.subscribe": {
      const s = sessions.get(keyOf(body));
      return { body: { first_seq: 1, head_seq: 0, dims: { cols: s?.cols ?? 80, rows: s?.rows ?? 24 }, state: s?.state ?? "running" } };
    }
    default:
      return { body: {} };
  }
}

function onInput(conn, b) {
  const s = sessions.get(keyOf(b));
  const ack = (through, error) => conn.write(encodeControl({ v: 1, kind: "evt", type: "pty.input_ack", body: { session_id: b.session_id, runtime_epoch: b.runtime_epoch, through_input_seq: through, ...(error ? { error } : {}) } }));
  if (!s) return;
  if (b.position <= s.last_input_seq) return ack(s.last_input_seq);
  if (b.position !== s.last_input_seq + 1) {
    if (!s.swallowing) ack(s.last_input_seq, "E_INPUT_GAP");
    return; // The fault: a gap refusal owed after the window refusal is never sent.
  }
  if (b.payload.toString("utf8").startsWith("REFUSE")) {
    s.swallowing = true;
    return ack(s.last_input_seq, "E_INPUT_WINDOW");
  }
  s.swallowing = false;
  s.last_input_seq = b.position;
  ack(s.last_input_seq);
}

try {
  unlinkSync(endpoint);
} catch {
  // No stale socket.
}
// The test helper stops hosts by binary name, and this one runs as `node`, so it
// stops itself: once kairosd's last link closes, it exits after 1 s.
let open = 0;
let idle = null;
const server = createServer((conn) => {
  open += 1;
  clearTimeout(idle);
  conn.on("close", () => {
    open -= 1;
    if (open === 0) idle = setTimeout(() => process.exit(0), 1_000);
  });
  const reader = new FrameDecoder();
  conn.on("error", () => {});
  conn.on("data", (chunk) => {
    for (const frame of reader.push(chunk)) {
      if (frame.frameType === FRAME_BINARY) {
        const b = parseBinary(frame.body);
        if (b.binType === BIN.input) onInput(conn, { session_id: b.sessionId, runtime_epoch: b.runtimeEpoch, position: b.position, payload: b.payload });
        continue;
      }
      if (frame.frameType !== FRAME_CONTROL) continue;
      const m = JSON.parse(frame.body.toString("utf8"));
      if (m.kind !== "req") continue;
      const r = handle(m.type, m.body ?? {});
      conn.write(encodeControl({ v: 1, kind: "res", id: m.id, type: m.type === "host.hello" ? "host.welcome" : m.type, ok: !r.error, ...(r.error ? { error: r.error } : { body: r.body }) }));
    }
  });
});
server.listen(endpoint);
// Never outlive a test that dies before connecting.
setTimeout(() => process.exit(0), 120_000).unref();
process.on("SIGTERM", () => process.exit(0));
