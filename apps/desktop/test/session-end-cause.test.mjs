// KAI-156 lane E: the agent pane's line when kairosd ended the agent's session itself because it sat
// idle (SessionView.end_cause from session.list).
import assert from "node:assert/strict";
import { test } from "node:test";
import { endCauseText, loadEndCause } from "../dist/renderer/session-end-cause.js";

const S = "01a24d79-0000-7000-8000-000000000001";

test("endCauseText: idle exit after N minutes, exit when done, nothing otherwise", () => {
  // KAI-166: the launch option and Settings › Suspend idle agents both end an idle agent; either way it is "suspended".
  assert.equal(endCauseText({ reason: "idle_exit", idle_minutes: 15, idle_since: "2026-12-06T22:00:00.000Z" }), "Suspended by Kairos after 15 min idle");
  assert.equal(endCauseText({ reason: "idle_exit", idle_minutes: 60, idle_since: "2026-12-06T22:00:00.000Z" }), "Suspended by Kairos after 1 hour idle");
  assert.equal(endCauseText({ reason: "idle_exit", idle_minutes: 240, idle_since: "2026-12-06T22:00:00.000Z" }), "Suspended by Kairos after 4 hours idle");
  assert.equal(endCauseText({ reason: "idle_exit", idle_minutes: 1440, idle_since: "2026-12-06T22:00:00.000Z" }), "Suspended by Kairos after 1 day idle");
  assert.equal(endCauseText({ reason: "idle_exit", idle_minutes: 0, idle_since: "2026-12-06T22:00:00.000Z" }), "Ended by Kairos when its turn ended (exit when done)");
  for (const none of [undefined, null, {}, { reason: "other" }]) assert.equal(endCauseText(none), null);
});

test("loadEndCause finds the runtime's session across session.list pages", async () => {
  const calls = [];
  const pages = [
    { sessions: [{ session_id: "other", runtime_epoch: 1 }], next_cursor: "c1" },
    { sessions: [{ session_id: S, runtime_epoch: 1 }, { session_id: S, runtime_epoch: 2, end_cause: { reason: "idle_exit", idle_minutes: 5, idle_since: "2026-12-06T22:00:00.000Z" } }], next_cursor: null },
  ];
  const call = async (type, body) => { calls.push([type, body]); return pages[calls.length - 1]; };
  assert.deepEqual(await loadEndCause(call, "task", { session_id: S, runtime_epoch: 2 }), { reason: "idle_exit", idle_minutes: 5, idle_since: "2026-12-06T22:00:00.000Z" });
  assert.deepEqual(calls, [["session.list", { task_id: "task" }], ["session.list", { task_id: "task", cursor: "c1" }]]);
  calls.length = 0;
  assert.equal(await loadEndCause(call, "task", { session_id: "other", runtime_epoch: 1 }), null, "an ordinary end has no line");
  calls.length = 0;
  assert.equal(await loadEndCause(async () => ({ sessions: [], next_cursor: null }), "task", { session_id: S, runtime_epoch: 9 }), null);
});
