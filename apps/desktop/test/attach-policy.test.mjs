// M15 section 5.5: what the view does when kairosd refuses its session.attach.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ATTACH_ATTEMPTS, BACKOFF_MAX_MS, BACKOFF_MIN_MS, attachRefusal } from "../dist/renderer/attach-policy.js";

test("transient refusals retry on M15's reconnect backoff (100 ms doubling to 2 s), bounded", () => {
  assert.equal(BACKOFF_MIN_MS, 100);
  assert.equal(BACKOFF_MAX_MS, 2_000);
  for (const code of ["E_STALE_EPOCH", "E_MODEL_UNAVAILABLE", "E_HOST_LOST"]) {
    const delays = [];
    for (let n = 1; n < ATTACH_ATTEMPTS; n += 1) {
      const d = attachRefusal(code, undefined, n);
      assert.equal(d.action, "retry", `${code} attempt ${n}`);
      delays.push(d.delayMs);
    }
    assert.deepEqual(delays, [100, 200, 400, 800, 1_600]);
    assert.deepEqual(attachRefusal(code, undefined, ATTACH_ATTEMPTS), { action: "ended" }, `${code} renders the ended state after the attempts`);
  }
});

test("E_HOST_LOST with host_error E_AUTH never retries: the honest end at once", () => {
  assert.deepEqual(attachRefusal("E_HOST_LOST", { host_error: "E_AUTH" }, 1), { action: "ended" });
  assert.equal(attachRefusal("E_HOST_LOST", { host_error: "E_TIMEOUT" }, 1).action, "retry");
});

test("a kairosd that is still loading is asked again until it answers, and that uses up no attempt (KAI-240)", async () => {
  const { AttachRetries } = await import("../dist/renderer/attach-policy.js");
  const retries = new AttachRetries();
  const delays = Array.from({ length: 20 }, () => retries.refused("E_NOT_READY", undefined, true)).map((d) => (assert.equal(d.action, "retry"), d.delayMs));
  assert.deepEqual(delays.slice(0, 7), [100, 200, 400, 800, 1_600, 2_000, 2_000]);
  assert.equal(retries.count, 0);
  assert.deepEqual(retries.refused("E_HOST_LOST", undefined, true), { action: "retry", delayMs: 100 });
});

test("an unknown session ends at once; other codes are not the attach policy's", () => {
  assert.deepEqual(attachRefusal("E_SESSION_UNKNOWN", undefined, 1), { action: "ended" });
  assert.deepEqual(attachRefusal("E_LEASE_HELD", undefined, 1), { action: "other" });
  assert.deepEqual(attachRefusal("E_INVALID_ARGUMENT", undefined, 1), { action: "other" });
});

// M15 section 9: E_SNAPSHOT_UNFAITHFUL answering session.attach. The connection is not
// attached, so the retried request is session.attach itself (never terminal.snapshot).
test("an unfaithful snapshot at attach retries the attach on the backoff, and a success starts the count over", async () => {
  const { AttachRetries } = await import("../dist/renderer/attach-policy.js");
  const retries = new AttachRetries();
  const engine = { reason: "engine_error" };
  assert.deepEqual(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true), { action: "retry", delayMs: 100 });
  assert.deepEqual(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true), { action: "retry", delayMs: 200 });
  retries.attached(); // The retried attach succeeded.
  assert.equal(retries.count, 0);
  assert.deepEqual(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true), { action: "retry", delayMs: 100 }, "a later refusal starts from the first try");
});

test("three unfaithful attaches end in the M15 section 9 banner with the reason, never a hang", async () => {
  const { AttachRetries, SNAPSHOT_TRIES } = await import("../dist/renderer/attach-policy.js");
  assert.equal(SNAPSHOT_TRIES, 3);
  const retries = new AttachRetries();
  const engine = { reason: "engine_error" };
  assert.equal(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true).action, "retry");
  assert.equal(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true).action, "retry");
  assert.deepEqual(retries.refused("E_SNAPSHOT_UNFAITHFUL", engine, true), { action: "banner", reason: "engine_error" });
});

test("a non-retryable unfaithful snapshot shows the banner at once; a missing reason still names the error", async () => {
  const { attachRefusal } = await import("../dist/renderer/attach-policy.js");
  assert.deepEqual(attachRefusal("E_SNAPSHOT_UNFAITHFUL", { reason: "approximation" }, 1, false), { action: "banner", reason: "approximation" });
  assert.deepEqual(attachRefusal("E_SNAPSHOT_UNFAITHFUL", undefined, 3, true), { action: "banner", reason: "unfaithful" });
});
