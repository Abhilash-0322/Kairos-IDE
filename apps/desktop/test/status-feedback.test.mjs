import assert from "node:assert/strict";
import { test } from "node:test";
import { sendFeedback, MARKER_NOTE_MAX } from "../dist/renderer/StatusMarker.js";
import { FakeBridge, statusView } from "./fake-bridge.mjs";

test("feedback contains the displayed status and bounded note, excluding unrelated terminal fields", async () => {
  const bridge = new FakeBridge(); bridge.on("status.feedback", async () => ({}));
  const shown = statusView({ stale: true });
  await sendFeedback(bridge, { agent_id: "a1", verdict: "wrong", correct: "blocked", note: "n".repeat(MARKER_NOTE_MAX + 10), surface: "header", shown,
    terminal: "TERMINAL_CANARY", transcript: "TRANSCRIPT_CANARY" });
  const body = bridge.callsOf("status.feedback")[0].body;
  assert.deepEqual(body.shown, shown); assert.equal(body.note.length, MARKER_NOTE_MAX);
  shown.state = "completed"; assert.equal(body.shown.state, "running");
  assert.doesNotMatch(JSON.stringify(body), /TERMINAL_CANARY|TRANSCRIPT_CANARY/);
  assert.deepEqual(Object.keys(body).sort(), ["agent_id", "correct", "note", "shown", "surface", "verdict"]);
});

test("feedback failures propagate so the actual popover can show Mark not saved", async () => {
  const bridge = new FakeBridge(); bridge.on("status.feedback", async () => { throw new Error("offline"); });
  await assert.rejects(sendFeedback(bridge, { agent_id: "a1", verdict: "right", correct: null, note: null, surface: "sidebar", shown: statusView() }), /offline/);
});
