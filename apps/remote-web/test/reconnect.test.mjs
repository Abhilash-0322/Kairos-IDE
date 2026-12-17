// The connection banner's machinery (strategy 4.3 items 4 and 5): retries at
// 1, 2, 5, 10, then 30 s; "unreachable" once the 30 s step is reached;
// resume from the event cursor without a reload; reload when the cursor
// expired; revocation over a live socket ends retrying and deletes the key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKOFF_MS, backoffDelay, isUnreachable } from "../dist-node/backoff.js";
import { control, fakeTimers, pairedFixture, waitFor } from "./helpers.mjs";

test("the schedule is 1, 2, 5, 10, then 30 s forever", () => {
  assert.deepEqual([...BACKOFF_MS], [1000, 2000, 5000, 10000, 30000]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9, 50].map(backoffDelay), [1000, 2000, 5000, 10000, 30000, 30000, 30000, 30000]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(isUnreachable), [false, false, false, false, true, true]);
});

test("a Mac that stops answering is retried on the schedule, and the banner turns unreachable at 30 s", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c } = control(fx, timers);
  t.after(() => c.stop());
  const states = [];
  c.onState((s) => states.push(s));
  c.start();
  await waitFor(() => c.state.state === "online", { label: "online" });
  fx.gateway.setDown(true);
  fx.gateway.dropAll();
  await waitFor(() => c.state.state === "reconnecting", { label: "reconnecting" });
  for (let i = 0; i < 6; i += 1) {
    const before = timers.delays.length;
    assert.ok(timers.fire(), `retry ${i + 1} was scheduled`);
    await waitFor(() => timers.delays.length > before, { label: `retry ${i + 2} scheduled` });
  }
  assert.deepEqual(timers.delays, [1000, 2000, 5000, 10000, 30000, 30000, 30000]);
  const reconnecting = states.filter((s) => s.state === "reconnecting");
  assert.deepEqual(reconnecting.map((s) => s.unreachable), [false, false, false, false, true, true, true]);
  fx.gateway.setDown(false);
  timers.fire();
  await waitFor(() => c.state.state === "online", { label: "back online" });
  const before = timers.delays.length;
  fx.gateway.dropAll();
  await waitFor(() => timers.delays.length > before, { label: "fresh schedule" });
  assert.equal(timers.delays.at(-1), 1000, "a successful connection resets the schedule");
});

test("retryNow skips the wait (app foregrounded, network back)", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c } = control(fx, timers);
  t.after(() => c.stop());
  c.start();
  await waitFor(() => c.state.state === "online");
  fx.gateway.dropAll();
  await waitFor(() => c.state.state === "reconnecting");
  assert.equal(timers.pending(), 1);
  c.retryNow();
  assert.equal(timers.pending(), 0, "the backoff timer is cancelled");
  await waitFor(() => c.state.state === "online", { label: "online after retryNow" });
});

test("a reconnect resumes from the event cursor: missed events replay and no reload is asked", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c } = control(fx, timers);
  t.after(() => c.stop());
  const messages = [];
  c.onEvent((m) => messages.push(m));
  c.start();
  const { load_id } = await c.beginLoad();
  fx.gateway.raiseAttention(1, "waiting_input", "Which branch should I base on?");
  await waitFor(() => messages.length === 1, { label: "live event" });
  const cursor = c.resumeCursor;
  assert.ok(cursor);
  fx.gateway.setDown(true);
  fx.gateway.dropAll();
  await waitFor(() => c.state.state === "reconnecting");
  fx.gateway.raiseAttention(0, "blocked", "Waiting on lane A1 fixtures");
  fx.gateway.raiseAttention(2, "failed", "Doc link check failed");
  fx.gateway.setDown(false);
  timers.fire();
  await waitFor(() => messages.length === 3, { label: "replayed events" });
  assert.deepEqual(messages.map((m) => m.kind), ["event", "event", "event"]);
  assert.ok(messages.every((m) => m.load_id === load_id), "the same load continues");
  assert.deepEqual(messages.slice(1).map((m) => m.event.body.payload.task_id), [fx.gateway.world.tasks[0].task_id, fx.gateway.world.tasks[2].task_id]);
});

test("an expired cursor asks for a reload instead of silently missing events", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c } = control(fx, timers);
  t.after(() => c.stop());
  const messages = [];
  c.onEvent((m) => messages.push(m));
  c.start();
  await c.beginLoad();
  fx.gateway.raiseAttention(1, "waiting_input", "q");
  await waitFor(() => messages.length === 1);
  fx.gateway.dropAll();
  await waitFor(() => c.state.state === "reconnecting");
  fx.gateway.raiseAttention(1, "waiting_input", "q2");
  fx.gateway.expireCursors();
  timers.fire();
  await waitFor(() => messages.some((m) => m.kind === "reload_required"), { label: "reload" });
  assert.equal(messages.find((m) => m.kind === "reload_required").reason, "cursor_expired");
});

test("revocation over a live socket closes it, stops retrying, and deletes the local key", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c, revokedCount } = control(fx, timers);
  t.after(() => c.stop());
  c.start();
  await waitFor(() => c.state.state === "online");
  const started = Date.now();
  fx.gateway.revoke(fx.deviceId);
  await waitFor(() => c.state.state === "revoked", { label: "revoked" });
  assert.ok(Date.now() - started < 1_000, "within 1 s");
  assert.equal(revokedCount(), 1);
  assert.equal(timers.pending(), 0, "no retry is scheduled");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await fx.store.load(), null, "the key and device ID are gone");
});

test("a device revoked while the phone was away learns it at the next ticket", async (t) => {
  const fx = await pairedFixture(t);
  const timers = fakeTimers();
  const { c } = control(fx, timers);
  t.after(() => c.stop());
  c.start();
  await waitFor(() => c.state.state === "online");
  fx.gateway.setDown(true);
  fx.gateway.dropAll();
  await waitFor(() => c.state.state === "reconnecting");
  fx.gateway.setDown(false);
  fx.gateway.devices.get(fx.deviceId).revoked = true;
  timers.fire();
  await waitFor(() => c.state.state === "revoked", { label: "revoked at ticket" });
  assert.equal(timers.pending(), 0);
});

// KAI-094 lane D round 3: an access or scope change on the Mac reaches a connected phone.
test("a grant change on the Mac (close 4409) reconnects at once, applies the new access, and reloads", async (t) => {
  const fx = await pairedFixture(t, "respond");
  const timers = fakeTimers();
  const { c, revokedCount } = control(fx, timers);
  t.after(() => c.stop());
  const messages = [];
  c.onEvent((m) => messages.push(m));
  c.start();
  const { load_id } = await c.beginLoad();
  await waitFor(() => c.state.state === "online");
  assert.equal(c.state.whoami.access, "respond");
  const started = Date.now();
  assert.equal(fx.gateway.updateGrant(fx.deviceId, { access: "operate" }), 1);
  // No backoff step: the reconnect is a 0 ms timer, not the 1 s first step.
  await waitFor(() => timers.pending() === 1 && c.state.state === "reconnecting", { label: "immediate retry scheduled" });
  assert.equal(timers.delays.at(-1), 0);
  timers.fire();
  await waitFor(() => c.state.state === "online" && c.state.whoami.access === "operate", { label: "operate after the grant change" });
  assert.ok(Date.now() - started < 1_000, "within 1 s");
  assert.equal(c.lastWhoami.access, "operate");
  const reload = await waitFor(() => messages.find((m) => m.kind === "reload_required"), { label: "reload" });
  assert.equal(reload.reason, "grant_changed");
  assert.equal(reload.load_id, load_id);
  assert.equal(revokedCount(), 0, "a grant change is not a revocation");
  assert.ok(await fx.store.load(), "the key stays");
});

test("a label-only update closes nothing", async (t) => {
  const fx = await pairedFixture(t, "respond");
  const { c } = control(fx, fakeTimers());
  t.after(() => c.stop());
  c.start();
  await waitFor(() => c.state.state === "online");
  assert.equal(fx.gateway.updateGrant(fx.deviceId, { access: "respond" }), 0);
});

test("probe applies a changed access on a live link (the backstop) and keeps the load", async (t) => {
  const fx = await pairedFixture(t, "respond");
  const { c } = control(fx, fakeTimers());
  t.after(() => c.stop());
  const messages = [];
  c.onEvent((m) => messages.push(m));
  const states = [];
  c.onState((s) => states.push(s.state));
  c.start();
  await c.beginLoad();
  await waitFor(() => c.state.state === "online");
  const generation = c.state.generation;
  fx.gateway.setAccess(fx.deviceId, "operate"); // no close: an older gateway, or a lost close frame
  await c.probe();
  assert.equal(c.state.state, "online");
  assert.equal(c.state.whoami.access, "operate", "the probe applied the new access");
  assert.equal(c.state.generation, generation, "the same connection");
  assert.equal(c.lastWhoami.access, "operate");
  assert.ok(!messages.some((m) => m.kind === "reload_required"), "an access change alone keeps the load");
  const before = states.length;
  await c.probe();
  assert.equal(states.length, before, "an unchanged whoami emits nothing");
});
