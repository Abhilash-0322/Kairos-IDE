#!/usr/bin/env node
// A scripted fake M2 pty/v1 host for the 1.7/1.10 launch-gate tests (KAI-046
// check 4). Same protocol subset as coalescing-host.mjs, with two faults the
// gates need, driven by argv markers:
//   "GATE:fail-spawn"   -> answers pty.spawn with E_SPAWN_FAILED.
//   "GATE:lose-answer"  -> records the session as running but never answers
//                          pty.spawn: the spawn landed, the answer was lost.
// GATE_HOST_MAX_SESSIONS (KAI-166) states limits.max_sessions in host.welcome and refuses a spawn
// past it with E_LIMIT_SESSIONS, as kairos-pty does at 64.
// Every mutating request is appended as one JSON line to GATE_HOST_LOG so a
// test can prove no action ran twice. Args are kairosd's dev spawn args.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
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
const maxSessions = process.env.GATE_HOST_MAX_SESSIONS ? Number(process.env.GATE_HOST_MAX_SESSIONS) : null;
const liveCount = () => [...sessions.values()].filter((s) => s.state === "running").length;
const log = (entry) => {
  if (process.env.GATE_HOST_LOG) appendFileSync(process.env.GATE_HOST_LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
};
const summary = (s) => ({ session_id: s.session_id, runtime_epoch: s.runtime_epoch, cols: s.cols, rows: s.rows, state: s.state, pid: process.pid, started_at: s.started_at, lease_gen: s.lease_gen, last_input_seq: s.last_input_seq, head_seq: 0, oldest_seq: 1, model_applied_seq: null, fidelity: "none", reads_paused: false, exit: s.exit });

/** Answers, or null to hold the answer forever (the answer-lost fault). */
function handle(type, body, conn) {
  switch (type) {
    case "host.hello":
      if (body.token !== token) return { error: { code: "E_AUTH", message: "token refused", retryable: false } };
      highestEpoch = Math.max(highestEpoch, body.controller_epoch);
      return { body: { protocol: { major: 1, minor: 0 }, host_instance_id: instance, host: { impl: "fake-gate", version: "0", pid: process.pid, started_at: new Date().toISOString(), build: "test" }, capabilities: [], limits: { input_window: 1_048_576, ...(maxSessions === null ? {} : { max_sessions: maxSessions }) }, highest_controller_epoch: highestEpoch, model_state: "disabled" } };
    case "session.list":
      return { body: { host_instance_id: instance, sessions: [...sessions.values()].map(summary) } };
    case "pty.spawn": {
      const key = keyOf(body);
      if (sessions.has(key)) {
        const s = sessions.get(key);
        log({ type: "pty.spawn", key, duplicate: true });
        return { body: { created: false, state: s.state, pid: process.pid, started_at: s.started_at } };
      }
      log({ type: "pty.spawn", key, argv: body.argv });
      if (maxSessions !== null && liveCount() >= maxSessions) return { error: { code: "E_LIMIT_SESSIONS", message: `at max_sessions ${maxSessions}`, retryable: true } };
      if ((body.argv ?? []).includes("GATE:fail-spawn")) {
        return { error: { code: "E_SPAWN_FAILED", message: "scripted gate fault: the command could not start", retryable: false } };
      }
      const s = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, cols: body.cols, rows: body.rows, state: "running", started_at: new Date().toISOString(), lease_gen: body.lease_gen, last_input_seq: 0, exit: null };
      sessions.set(key, s);
      if ((body.argv ?? []).includes("GATE:lose-answer")) return null; // The spawn landed; the answer never arrives.
      return { body: { created: true, state: "running", pid: process.pid, started_at: s.started_at } };
    }
    case "pty.terminate": {
      const s = sessions.get(keyOf(body));
      log({ type: "pty.terminate", key: keyOf(body) });
      if (s) {
        s.state = "exited";
        s.exit = { reason: "terminated", exit_code: 0, signal: "SIGTERM", output_complete: true, tree_clean: true, survivors: [], final_seq: 0 };
        // The exit report a real host sends: kairosd moves the record to exited on it.
        queueMicrotask(() =>
          conn.write(encodeControl({ v: 1, kind: "evt", type: "session.state", body: { session_id: s.session_id, runtime_epoch: s.runtime_epoch, state: "exited", exit: s.exit } })),
        );
      }
      return { body: { state: "exited" } };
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
  if (b.position !== s.last_input_seq + 1) return ack(s.last_input_seq, "E_INPUT_GAP");
  s.last_input_seq = b.position;
  ack(s.last_input_seq);
}

try {
  unlinkSync(endpoint);
} catch {
  // No stale socket.
}
// Stops itself once kairosd's last link closes (the helper kills by binary
// name, and this fixture runs as `node`).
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
      const r = handle(m.type, m.body ?? {}, conn);
      if (r === null) continue; // Answer-lost fault: never respond.
      conn.write(encodeControl({ v: 1, kind: "res", id: m.id, type: m.type === "host.hello" ? "host.welcome" : m.type, ok: !r.error, ...(r.error ? { error: r.error } : { body: r.body }) }));
    }
  });
});
server.listen(endpoint);
setTimeout(() => process.exit(0), 120_000).unref();
process.on("SIGTERM", () => process.exit(0));
