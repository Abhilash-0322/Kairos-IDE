// Fake kairos-term for host conformance (M2 section 14, "Fake model").
// It implements the section 9 channel with fixed snapshots, and a test can
// stall it, crash it, or make it refuse, through a control socket named by
// KAIROS_FAKE_MODEL_CONTROL (newline-delimited JSON).
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { BIN, BINARY, Reader, binary, control, parseBinaryBody } from "../lib/codec.mjs";

const MAX_CHUNK = 262_144;
const sessions = new Map();
const log = { opens: [], closes: [], resizes: [], replies: [], pings: 0, hello: null };
const mode = { stall: false, ignorePing: false, unfaithful: null, snapshotDelayMs: 0, snapshotBytes: 300_000, reply: null };
const reader = new Reader();
const keyOf = (body) => `${body.session_id}/${body.runtime_epoch}`;
let appliedTimer = null;

function send(message) {
  process.stdout.write(control({ v: 1, ...message }));
}

function respond(id, type, body) {
  send({ kind: "res", id, type, ok: true, body });
}

function scheduleApplied() {
  if (appliedTimer !== null || mode.stall) {
    return;
  }
  appliedTimer = setTimeout(() => {
    appliedTimer = null;
    for (const s of sessions.values()) {
      if (s.through > s.reported) {
        s.reported = s.through;
        send({ kind: "evt", type: "model.applied", body: { ...s.key, through_seq: s.through } });
      }
    }
  }, 10);
}

function onRequest(message) {
  const { id, type, body } = message;
  switch (type) {
    case "model.hello":
      log.hello = body;
      respond(id, type, { pid: process.pid, engine: { name: "fake-model", version: "1" }, capabilities: [] });
      return;
    case "model.open":
      sessions.set(keyOf(body), {
        key: { session_id: body.session_id, runtime_epoch: body.runtime_epoch },
        first: body.first_seq,
        through: body.first_seq - 1,
        reported: body.first_seq - 1,
        fidelity: body.fidelity,
        cols: body.cols,
        rows: body.rows,
        feeds: 0,
        replays: 0,
        bytes: 0,
        hash: createHash("sha256"),
      });
      log.opens.push({ ...body, palette: undefined });
      respond(id, type, {});
      return;
    case "model.close":
      sessions.delete(keyOf(body));
      log.closes.push(keyOf(body));
      respond(id, type, {});
      return;
    case "model.ping":
      log.pings += 1;
      if (!mode.ignorePing) {
        respond(id, type, {});
      }
      return;
    case "model.snapshot":
      setTimeout(() => snapshot(id, body), mode.snapshotDelayMs);
      return;
    default:
      send({ kind: "res", id, type, ok: false, error: { code: "E_UNKNOWN_TYPE", message: type, retryable: false } });
  }
}

function snapshot(id, body) {
  const s = sessions.get(keyOf(body));
  if (!s) {
    send({ kind: "res", id, type: "model.snapshot", ok: false, error: { code: "E_MODEL_UNAVAILABLE", message: "not open", retryable: false } });
    return;
  }
  if (mode.unfaithful) {
    send({ kind: "res", id, type: "model.snapshot", ok: false, error: { code: "E_SNAPSHOT_UNFAITHFUL", message: "refused", retryable: false, details: { reason: mode.unfaithful } } });
    return;
  }
  const head = Buffer.from(`SNAP:${keyOf(body)}:${s.through}:`);
  const content = Buffer.alloc(Math.min(mode.snapshotBytes, body.max_bytes), 0x2e);
  head.copy(content, 0, 0, Math.min(head.length, content.length));
  const chunks = Math.ceil(content.length / MAX_CHUNK);
  respond(id, "model.snapshot", {
    snapshot: {
      ...s.key,
      snapshot_id: `snap-${Date.now()}`,
      format: 1,
      seq: s.through,
      cols: s.cols,
      rows: s.rows,
      bytes: content.length,
      chunks,
      sha256: createHash("sha256").update(content).digest("hex"),
      fidelity: s.fidelity,
      approximations: [],
      scrollback_rows: 0,
      scrollback_dropped_rows: 0,
      active_buffer: "normal",
      sync_active: false,
      carry_bytes: 0,
      engine: { name: "fake-model", version: "1", adapter_version: "1" },
      captured_at: new Date().toISOString(),
    },
  });
  for (let index = 0; index < chunks; index += 1) {
    process.stdout.write(binary({ binType: BIN.snapshot_chunk, sessionId: s.key.session_id, epoch: s.key.runtime_epoch, position: index, payload: content.subarray(index * MAX_CHUNK, (index + 1) * MAX_CHUNK) }));
  }
}

function onFeed(b) {
  const s = sessions.get(`${b.sessionId}/${b.epoch}`);
  if (!s) {
    return;
  }
  const replay = (b.flags & 1) === 1;
  s.feeds += 1;
  if (replay) {
    s.replays += 1;
  }
  s.bytes += b.payload.length;
  s.hash.update(b.payload);
  s.through = Math.max(s.through, b.position);
  if (mode.reply && b.payload.includes(mode.reply.trigger)) {
    log.replies.push({ seq: b.position, replay });
    process.stdout.write(binary({ binType: BIN.model_reply, sessionId: b.sessionId, epoch: b.epoch, position: b.position, payload: Buffer.from(replay ? mode.reply.replayBytes : mode.reply.bytes) }));
  }
  scheduleApplied();
}

let gate = Promise.resolve();
function serve(chunk) {
  for (const f of reader.push(chunk)) {
    if (f.violation) {
      process.stderr.write(`fake-model: ${f.violation}\n`);
      process.exit(3);
    }
    if (f.type === BINARY) {
      const b = parseBinaryBody(f.body);
      if (b.binType === BIN.model_feed) {
        onFeed(b);
      }
      continue;
    }
    const message = JSON.parse(f.body.toString("utf8"));
    if (message.kind === "req") {
      onRequest(message);
    } else if (message.kind === "evt" && message.type === "model.resize") {
      const s = sessions.get(keyOf(message.body));
      log.resizes.push({ key: keyOf(message.body), seq: message.body.seq, cols: message.body.cols, rows: message.body.rows });
      if (s) {
        s.cols = message.body.cols;
        s.rows = message.body.rows;
        s.through = Math.max(s.through, message.body.seq);
        scheduleApplied();
      }
    }
  }
}
process.stdin.on("data", (chunk) => {
  gate = gate.then(() => serve(chunk));
});
process.stdin.on("end", () => {
  gate = gate.then(() => process.exit(0));
});

const controlPath = process.env.KAIROS_FAKE_MODEL_CONTROL;
if (controlPath) {
  // Serve the host only after the test's sticky settings arrive.
  let release;
  gate = new Promise((resolve) => {
    release = resolve;
  });
  const socket = createConnection(controlPath);
  socket.on("close", () => release());
  socket.on("error", () => {});
  let buffered = "";
  socket.write(`${JSON.stringify({ hello: process.pid })}\n`);
  socket.on("data", (chunk) => {
    buffered += chunk;
    let newline;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const command = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (command.crash) {
        process.exit(1);
      }
      Object.assign(mode, command.set ?? {});
      release();
      if (command.id === 0) {
        continue;
      }
      if (command.set && command.set.stall === false) {
        scheduleApplied();
      }
      const state = {};
      for (const [k, s] of sessions) {
        state[k] = { first: s.first, through: s.through, fidelity: s.fidelity, feeds: s.feeds, replays: s.replays, bytes: s.bytes, sha256: s.hash.copy().digest("hex") };
      }
      socket.write(`${JSON.stringify({ reply: command.id, pid: process.pid, sessions: state, log })}\n`);
    }
  });
}
