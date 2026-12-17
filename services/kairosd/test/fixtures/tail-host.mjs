#!/usr/bin/env node
// A scripted fake M2 pty/v1 host WITH a model, for outline 2.6's snapshot-install tests (KAI-062).
// Same protocol subset as gate-host.mjs, plus `stream.snapshot` (an empty, valid snapshot at the
// session's head) and two faults driven by argv markers on the spawned command:
//   "TAIL:expire-<n>" -> the first n stream.subscribe calls for that session answer E_SEQ_EXPIRED,
//                        as a ring that expired between the snapshot and its tail would.
//   "TAIL:flood"      -> before answering the first stream.subscribe, write 3 MiB of output (64 KiB
//                        frames), so the tail outgrows client_window while the snapshot installs.
//   "TAIL:lease-<fault>-<n>" -> the first n lease.set calls for that session fail (KAI-089): `fail`
//                        answers an error, `drop` closes the controller link (a host-link reconnect),
//                        `hang` never answers (kairosd's request times out). Later calls apply.
//   "TAIL:rewind"     -> subscribe 1 pumps seq 1..10 over time; a second subscribe with
//                        from_seq <= head first writes two frames AHEAD of the head (as the old
//                        subscription's in-flight tail would), then answers, then replays from_seq..head.
//   "TAIL:rewind-fail" -> like TAIL:rewind, but the second subscribe answers E_SEQ_EXPIRED after
//                        the stale frames: no replay covers what a discard window would eat.
// Every request, and every input frame it accepts (KAI-128 lane 5: position, lease_gen, payload),
// is appended as one JSON line to GATE_HOST_LOG.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
import { fixtureArg, fixtureEndpoint } from "./fixture-args.mjs";
import { createServer } from "node:net";

import { createHash } from "node:crypto";
import { BIN, FRAME_BINARY, FRAME_CONTROL, FrameDecoder, encodeBinary, encodeControl, parseBinary } from "@kairos/ksp/pty";

const arg = (flag) => fixtureArg(flag);
const endpoint = fixtureEndpoint();
const token = readFileSync(arg("--token-file"), "utf8").trim();
const instance = randomUUID();
const sessions = new Map();
let highestEpoch = 0;
const keyOf = (b) => `${b.session_id}/${b.runtime_epoch}`;
const log = (entry) => {
  if (process.env.GATE_HOST_LOG) appendFileSync(process.env.GATE_HOST_LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
};
const summary = (s) => ({ session_id: s.session_id, runtime_epoch: s.runtime_epoch, cols: s.cols, rows: s.rows, state: s.state, pid: process.pid, started_at: s.started_at, lease_gen: s.lease_gen, last_input_seq: s.last_input_seq, head_seq: s.head_seq, oldest_seq: 1, model_applied_seq: s.head_seq, fidelity: "declared", reads_paused: false, exit: s.exit });

/** Answers, or null to hold the answer forever (the answer-lost fault). */
function handle(type, body, conn) {
  switch (type) {
    case "host.hello":
      if (body.token !== token) return { error: { code: "E_AUTH", message: "token refused", retryable: false } };
      highestEpoch = Math.max(highestEpoch, body.controller_epoch);
      return { body: { protocol: { major: 1, minor: 0 }, host_instance_id: instance, host: { impl: "fake-tail", version: "0", pid: process.pid, started_at: new Date().toISOString(), build: "test" }, capabilities: [], limits: { input_window: 1_048_576 }, highest_controller_epoch: highestEpoch, model_state: "ready" } };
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
      if ((body.argv ?? []).includes("GATE:fail-spawn")) {
        return { error: { code: "E_SPAWN_FAILED", message: "scripted gate fault: the command could not start", retryable: false } };
      }
      const s = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, cols: body.cols, rows: body.rows, state: "running", started_at: new Date().toISOString(), lease_gen: body.lease_gen, last_input_seq: 0, exit: null, head_seq: 0, subscribes: 0,
        expire: Number(((body.argv ?? []).find((a) => a.startsWith("TAIL:expire-")) ?? "TAIL:expire-0").slice(12)), flood: (body.argv ?? []).includes("TAIL:flood"), rewind: (body.argv ?? []).includes("TAIL:rewind-fail") ? "fail" : (body.argv ?? []).includes("TAIL:rewind") ? "ok" : null,
        leaseFault: /^TAIL:lease-(fail|drop|hang)-(\d+)$/.exec((body.argv ?? []).find((a) => a.startsWith("TAIL:lease-")) ?? "") };
      if (s.leaseFault) s.leaseFaultsLeft = Number(s.leaseFault[2]);
      sessions.set(key, s);
      if ((body.argv ?? []).includes("GATE:lose-answer")) return null; // The spawn landed; the answer never arrives.
      const ended = (body.argv ?? []).find((a) => a === "GATE:exit-before-answer" || a === "GATE:exit-after-answer");
      if (ended !== undefined) { // The command ends at once: its exit event leaves just before or just after this answer.
        s.state = "exited";
        s.exit = { reason: "exited", exit_code: 3, signal: null, output_complete: true, tree_clean: true, survivors: [], final_seq: 0 };
        const report = () => conn.write(encodeControl({ v: 1, kind: "evt", type: "stream.exit", body: { session_id: s.session_id, runtime_epoch: s.runtime_epoch, seq: 0, exit: s.exit } }));
        if (ended === "GATE:exit-before-answer") report(); else setImmediate(report);
      }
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
      if (s?.leaseFault && s.leaseFaultsLeft > 0) {
        s.leaseFaultsLeft -= 1;
        log({ type: "lease.set", key: keyOf(body), lease_gen: body.lease_gen, fault: s.leaseFault[1] });
        if (s.leaseFault[1] === "fail") return { error: { code: "E_INTERNAL", message: "scripted lease.set fault", retryable: true } };
        if (s.leaseFault[1] === "drop") conn.destroy();
        return null; // drop or hang: no answer on this link.
      }
      log({ type: "lease.set", key: keyOf(body), lease_gen: body.lease_gen });
      if (s) s.lease_gen = body.lease_gen;
      return { body: {} };
    }
    case "stream.snapshot": {
      const s = sessions.get(keyOf(body));
      if (!s) return { error: { code: "E_NOT_FOUND", message: "no such session", retryable: false } };
      log({ type: "stream.snapshot", key: keyOf(body), seq: s.head_seq });
      return { body: { snapshot: {
        session_id: s.session_id, runtime_epoch: s.runtime_epoch, snapshot_id: randomUUID(), format: 1, seq: s.head_seq, cols: s.cols, rows: s.rows,
        bytes: 0, chunks: 0, sha256: createHash("sha256").digest("hex"), fidelity: "declared", approximations: [],
        scrollback_rows: 0, scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false, carry_bytes: 0,
        engine: { name: "fake-tail", version: "0", adapter_version: "0" }, captured_at: new Date().toISOString(),
      } } };
    }
    case "stream.subscribe": {
      const s = sessions.get(keyOf(body));
      if (!s) return { error: { code: "E_NOT_FOUND", message: "no such session", retryable: false } };
      s.subscribes += 1;
      log({ type: "stream.subscribe", key: keyOf(body), n: s.subscribes, from_seq: body.from_seq });
      if (s.subscribes <= s.expire) {
        s.head_seq += 10; // The ring moved on while the snapshot was taken.
        return { error: { code: "E_SEQ_EXPIRED", message: "from_seq is older than the ring", retryable: true } };
      }
      if (s.rewind) {
        const frame = (seq) => conn.write(encodeBinary({ binType: BIN.output, flags: 0, sessionId: s.session_id, runtimeEpoch: s.runtime_epoch, position: seq, leaseGen: 0, payload: Buffer.from(`f${seq}`) }));
        if (s.subscribes === 1) {
          // Pump 1..10 over time; the test waits for them before re-attaching.
          s.timer = setInterval(() => {
            if (s.head_seq >= 10) { clearInterval(s.timer); s.timer = null; return; }
            s.head_seq += 1;
            frame(s.head_seq);
          }, 15);
          return { body: { first_seq: 1, head_seq: s.head_seq, dims: { cols: s.cols, rows: s.rows }, state: s.state } };
        }
        const from = Number(body.from_seq);
        if (s.subscribes === 2) {
          // Stale tail: two frames from the old subscription's position, ahead
          // of anything a rewound subscription will replay, before the response.
          s.head_seq += 1; frame(s.head_seq);
          s.head_seq += 1; frame(s.head_seq);
          if (s.rewind === "fail") return { error: { code: "E_SEQ_EXPIRED", message: "from_seq has left the ring", retryable: true } };
        }
        const head = s.head_seq;
        queueMicrotask(() => { for (let seq = from; seq <= head; seq += 1) frame(seq); });
        return { body: { first_seq: from, head_seq: head, dims: { cols: s.cols, rows: s.rows }, state: s.state } };
      }
      const first = s.head_seq + 1;
      if (s.flood && s.subscribes === 1) {
        const payload = Buffer.alloc(65_536, 0x61);
        for (let i = 0; i < 48; i += 1) {
          s.head_seq += 1;
          conn.write(encodeBinary({ binType: BIN.output, flags: 0, sessionId: s.session_id, runtimeEpoch: s.runtime_epoch, position: s.head_seq, leaseGen: 0, payload }));
        }
      }
      return { body: { first_seq: first, head_seq: s.head_seq, dims: { cols: s.cols, rows: s.rows }, state: s.state } };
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
  log({ type: "input", key: keyOf(b), position: b.position, lease_gen: b.lease_gen, payload: Buffer.from(b.payload).toString("utf8") });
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
        if (b.binType === BIN.input) onInput(conn, { session_id: b.sessionId, runtime_epoch: b.runtimeEpoch, position: b.position, lease_gen: b.leaseGen, payload: b.payload });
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
