// Kairos's Codex hook client (outline 1.6; KAI-026 trust review mitigations M3, M4, M5).
//
// Codex runs this as a command hook: `<node> <this file> --socket <ksp.sock> --token <hook token>
// --session <session_id> --epoch <n>`, with the event JSON on stdin. It reports one observation to
// kairosd over KSP as role `hook`, authenticated by the per-runtime hook token at `hello` (M8 section
// 8.4), and exits.
//
// Status-only (M4): it always exits 0 and writes nothing to stdout or stderr, so it never blocks,
// rewrites, approves, or injects context. It gives up after DEADLINE_MS, inside Codex's 1 s timeout.
// It keeps only event name, ids, the tool name, the session source, and (Claude, KAI-105) the
// notification type and is_interrupt flag (M5). Antigravity (KAI-218) runs it as its status line
// command, whose JSON names no event: it keeps agent_state, conversation_id and
// tool_confirmation_pending, never the account's email, title or quota. Message and tool input
// and output never leave this process. One exception, approved by the maintainer as KAI-088 decision D1
// (2026-11-24): on UserPromptSubmit it forwards the payload's `prompt` field, the user's own typed
// input, as `user_prompt`, truncated so the report body stays under M8's 64 KiB cap
// (`user_prompt_truncated`). Codex fires UserPromptSubmit before any hook adds context, and this
// client forwards no other field, so injected context, tool I/O, and assistant text never leave.
// It reads no environment variable and logs nothing.
//
// Self-contained on purpose: M3 hashes this one file at launch, so it imports only node: builtins.
// It must stay byte-identical to the packaged copy; any edit changes CODEX_HOOK_CLIENT_SHA256.
import { createConnection } from "node:net";

const DEADLINE_MS = 800;
const MAX_STDIN = 64 * 1024;
const KEEP = ["hook_event_name", "session_id", "turn_id", "tool_name", "source", "agent_type", "agent_id", "notification_type", "agent_state", "conversation_id"];
/**
 * Boolean classification fields: PostToolUseFailure's `is_interrupt` (KAI-105, Claude Code) and the
 * Antigravity status line's open approval dialog (KAI-218).
 */
const KEEP_BOOLEAN = ["is_interrupt", "tool_confirmation_pending"];
/** Budget for `user_prompt` as serialized JSON, so the whole agent.report body stays under 64 KiB. */
const MAX_PROMPT_JSON = 60 * 1024;

const done = () => process.exit(0);
setTimeout(done, DEADLINE_MS);
process.on("uncaughtException", done);
process.on("unhandledRejection", done);

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? (process.argv[i + 1] ?? null) : null;
}

const socketPath = arg("socket");
const token = arg("token");
const sessionId = arg("session");
const epoch = Number(arg("epoch"));
if (!socketPath || !token || !/^[0-9a-f]{64}$/.test(token) || !sessionId || !Number.isInteger(epoch) || epoch < 1) done();

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on("data", (c) => {
      size += c.length;
      if (size > MAX_STDIN) resolve(null);
      else chunks.push(c);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(null));
  });
}

/** One M2/KSP control frame: u32 big-endian body length, frame type 0x01, three zero bytes, JSON body. */
function frame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head[4] = 0x01;
  return Buffer.concat([head, body]);
}

const raw = await readStdin();
let event = null;
try {
  event = raw === null ? null : JSON.parse(raw);
} catch {
  event = null;
}
if (event === null || typeof event !== "object" || Array.isArray(event)) done();

// The process start, not now: Claude runs status hooks async (KAI-105), so two hooks spawned in
// order may finish starting node out of order; the spawn time keeps their order.
const observation = { kairos_observed_at: Math.round(performance.timeOrigin) };
for (const key of KEEP) if (typeof event[key] === "string" && event[key].length <= 256) observation[key] = event[key];
for (const key of KEEP_BOOLEAN) if (typeof event[key] === "boolean") observation[key] = event[key];
if (event.hook_event_name === "UserPromptSubmit" && typeof event.prompt === "string") {
  // Whole code points only; JSON escaping can grow a character up to six bytes, so measure serialized.
  // A lone surrogate (an escaped \ud800 in Codex's JSON) becomes U+FFFD, so every consumer decodes cleanly.
  let prompt = event.prompt.toWellFormed();
  let truncated = false;
  if (Buffer.byteLength(JSON.stringify(prompt), "utf8") > MAX_PROMPT_JSON) {
    const points = Array.from(prompt);
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(JSON.stringify(points.slice(0, mid).join("")), "utf8") <= MAX_PROMPT_JSON) lo = mid;
      else hi = mid - 1;
    }
    prompt = points.slice(0, lo).join("");
    truncated = true;
  }
  observation.user_prompt = prompt;
  if (truncated) observation.user_prompt_truncated = true;
}

const socket = createConnection(socketPath);
socket.on("error", done);
socket.on("close", done);
let buffer = Buffer.alloc(0);
let helloOk = false;
socket.on("connect", () => {
  socket.write(
    frame({
      v: 1,
      kind: "req",
      id: "1",
      type: "hello",
      body: { protocol: { major: 1, minor: 0 }, token, role: "hook", capabilities: [], client: { name: "kairos-codex-hook", version: "1" } },
    }),
  );
});
socket.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 8) {
    const length = buffer.readUInt32BE(0);
    if (buffer.length < 8 + length) return;
    const type = buffer[4];
    const body = buffer.subarray(8, 8 + length);
    buffer = buffer.subarray(8 + length);
    if (type !== 0x01) continue;
    let message;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      return done();
    }
    if (message?.kind !== "res") continue;
    if (message.id === "1") {
      if (message.ok !== true) return socket.end(done);
      helloOk = true;
      socket.write(frame({ v: 1, kind: "req", id: "2", type: "agent.report", body: { kind: "observation", session_id: sessionId, runtime_epoch: epoch, observation } }));
    } else if (message.id === "2" && helloOk) {
      return socket.end(done);
    }
  }
});
