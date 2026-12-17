// KAI-127 (the maintainer, 2026-12-03): looking at an agent marks its finished turn viewed, so its green
// "ready for review" turns gray "idle". The app acknowledges (M20 attention.set acknowledge) only open,
// unread turn ends and completions, once per record change, and never on a timer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markViewed, recordsToMarkViewed, resetMarkViewed, VIEW_DWELL_MS } from "../dist/renderer/viewed.js";

const rec = (over = {}) => ({
  attention_id: "a1", kind: "waiting_input", reason: null, resolved_at: null, acknowledged_at: null,
  raised_at: "2026-12-03T00:00:00.000Z", updated_at: "2026-12-03T00:00:00.000Z", ...over,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("viewing marks only open, unread finished turns and completions", () => {
  const records = [
    rec(),
    rec({ attention_id: "c1", kind: "completed" }),
    rec({ attention_id: "q1", reason: "question" }),
    rec({ attention_id: "p1", kind: "waiting_approval" }),
    rec({ attention_id: "b1", kind: "blocked" }),
    rec({ attention_id: "f1", kind: "failed" }),
    rec({ attention_id: "r1", acknowledged_at: "2026-12-03T00:00:01.000Z", updated_at: "2026-12-03T00:00:01.000Z" }),
    rec({ attention_id: "x1", resolved_at: "2026-12-03T00:00:02.000Z" }),
  ];
  assert.deepEqual(recordsToMarkViewed(records).map((r) => r.attention_id), ["a1", "c1"], "questions, prompts, blocks, and errors wait for an answer, not a look");
  assert.deepEqual(recordsToMarkViewed(undefined), []);
  assert.deepEqual(recordsToMarkViewed([{ ...rec(), attention_id: undefined }]), [], "a record without an ID is never sent");
});

test("each record change is acknowledged once; a reopened record is sent again; a failure waits for the next look", async () => {
  resetMarkViewed();
  const calls = [];
  let fail = false;
  const call = async (type, body) => {
    calls.push([type, body]);
    if (fail) throw Object.assign(new Error("down"), { code: "E_DAEMON_UNAVAILABLE" });
    return {};
  };
  assert.equal(markViewed(call, [rec()]), 1);
  assert.equal(calls[0][0], "attention.set");
  assert.deepEqual(Object.keys(calls[0][1]).sort(), ["attention_id", "command_id", "op"]);
  assert.equal(calls[0][1].op, "acknowledge");
  assert.equal(calls[0][1].attention_id, "a1");
  assert.equal(markViewed(call, [rec()]), 0, "the same record change is sent once");
  const reopened = rec({ acknowledged_at: "2026-12-03T00:00:30.000Z", updated_at: "2026-12-03T00:01:00.000Z" });
  assert.equal(markViewed(call, [reopened]), 1, "a turn that ended again after the view is sent again");
  assert.notEqual(calls[1][1].command_id, calls[0][1].command_id, "each acknowledge mints its own command_id");

  fail = true;
  assert.equal(markViewed(call, [rec({ attention_id: "e1" })]), 1);
  await settle();
  fail = false;
  assert.equal(calls.length, 3, "nothing retried by itself");
  assert.equal(markViewed(call, [rec({ attention_id: "e1" })]), 1, "the next look tries a failed record again");
  assert.ok(VIEW_DWELL_MS > 0 && VIEW_DWELL_MS <= 1_000, "a short dwell, so skimming past agents marks nothing");
});
