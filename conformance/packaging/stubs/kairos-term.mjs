#!/usr/bin/env node
// Stub kairos-term (KAI-008). The headless terminal model runs as its own
// process under the PTY host (D1: C). It idles until the host closes its stdin.
// Under the Rust host (--model process) it is the host's model child, so it
// answers the M2 section 9 channel on stdin and stdout and keeps no terminal
// state. The Node stub host never writes to it, so there it only idles.
import { FRAME_CONTROL, encodeControl, frameReader, runtimeLayout, refuseOutsideRuntime, logLine } from "../lib/common.js";

const layout = runtimeLayout(import.meta.url);
refuseOutsideRuntime(layout, "kairos-term");
logLine(layout, "kairos-term", `started from ${layout.rt} on ${process.execPath}`);

const replies = {
  "model.hello": () => ({ pid: process.pid, engine: { name: "kairos-term-stub", version: "0.0.0" }, capabilities: [] }),
  "model.ping": () => ({}),
  "model.open": () => ({}),
  "model.close": () => ({}),
};
const read = frameReader();
process.stdin.on("data", (chunk) => {
  const fail = (why) => {
    logLine(layout, "kairos-term", `model channel closed: ${why}`);
    process.exit(3);
  };
  let frames;
  try {
    frames = read(chunk);
  } catch (error) {
    fail(error.message);
  }
  for (const frame of frames) {
    let message = null;
    if (frame.type === FRAME_CONTROL) {
      try {
        message = JSON.parse(frame.body.toString("utf8"));
      } catch {
        fail("control body is not JSON");
      }
    }
    if (message?.kind !== "req") {
      continue; // Feeds and events need no answer from a stub.
    }
    const reply = replies[message.type];
    process.stdout.write(
      encodeControl(
        reply
          ? { v: 1, kind: "res", id: message.id, type: message.type, ok: true, body: reply() }
          : { v: 1, kind: "res", id: message.id, type: message.type, ok: false, error: { code: "E_UNKNOWN_TYPE", message: `the stub model does not serve ${message.type}`, retryable: false } },
      ),
    );
  }
});

const idle = setInterval(() => {}, 60_000);
process.stdin.on("end", () => {
  clearInterval(idle);
  process.exit(0);
});
process.stdin.resume();
process.on("SIGTERM", () => process.exit(0));
