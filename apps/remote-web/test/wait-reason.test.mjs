// KAI-105 (the maintainer 2026-11-30): the phone says "Has a question" only for a question, and an idle
// agent's dot is not the attention dot. KAI-127 (2026-12-03): a finished turn reads "Ready for review"
// (green) until someone views it, then Idle (gray); the dots use the desktop's tones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { kindLabel } from "../dist-node/attention.js";
import { markerTone } from "../dist-node/ui/common.js";

const view = (state, wait_reason) => ({ state, activity: "known", source: "hook", channel: "c", since: "2026-11-30T00:00:00.000Z", confirmed_at: "2026-11-30T00:00:00.000Z", stale: false, provider_state: null, corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason });

test("a waiting_input record is ready for review, then Idle once viewed, unless it records reason question", () => {
  assert.equal(kindLabel({ kind: "waiting_input", reason: null, summary: "Idle, ready for the next prompt", acknowledged_at: null }), "Ready for review");
  const viewed = "2026-12-03T00:00:05.000Z";
  assert.equal(kindLabel({ kind: "waiting_input", reason: null, acknowledged_at: viewed, updated_at: viewed }), "Idle");
  assert.equal(kindLabel({ kind: "waiting_input", reason: null, acknowledged_at: viewed, updated_at: "2026-12-03T00:00:09.000Z" }), "Ready for review", "a turn that ended again after the view is unread");
  assert.equal(kindLabel({ kind: "blocked", reason: null, channel: "claude:hook:StopFailure" }), "Error");
  assert.equal(kindLabel({ kind: "blocked", reason: null, channel: "ksp:attention.set" }), "Blocked");
  assert.equal(kindLabel({ kind: "waiting_input", reason: "question", summary: "Asked a question" }), "Has a question");
  assert.equal(kindLabel({ kind: "waiting_approval", reason: null }), "Needs approval");
  assert.equal(kindLabel({ kind: "something_new" }), "something_new");
});

test("an idle agent's dot is gray; a question, an approval, or a block needs you; an unread finished turn is green", () => {
  assert.equal(markerTone(view("waiting_input", "turn_end")), "idle");
  assert.equal(markerTone(view("waiting_input", "question")), "needs-you");
  assert.equal(markerTone(view("waiting_input", null)), "idle", "no reason reads idle, in text and in tone (2026-12-03)");
  assert.equal(markerTone(view("waiting_approval", null)), "needs-you");
  assert.equal(markerTone(view("blocked", null)), "needs-you");
  assert.equal(markerTone(view("running", null)), "working");
  assert.equal(markerTone(view("failed", null)), "error");
  assert.equal(markerTone({ ...view("blocked", null), channel: "claude:hook:StopFailure" }), "error", "a provider's API error is red");
  const unread = { attention_id: "a1", kind: "waiting_input", reason: null, resolved_at: null, acknowledged_at: null };
  assert.equal(markerTone(view("waiting_input", "turn_end"), [unread]), "review");
  assert.equal(markerTone(view("waiting_input", "turn_end"), [{ ...unread, acknowledged_at: "2026-12-03T00:00:05.000Z", updated_at: "2026-12-03T00:00:05.000Z" }]), "idle");
});
