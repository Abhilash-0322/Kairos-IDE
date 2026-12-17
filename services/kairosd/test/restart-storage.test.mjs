// KAI-159 lane 2: the restart engine's storage half on real storage workers (launch module).
// restart.candidates reads what eligibility needs; restart.reclassify moves an OS-stop signal death
// (row 11 `failed`, the 2026-12-07 Kimi case) to `sleeping` and nothing else; restart.suspend_record
// records a suspend for a live generation only; a suspend's terminate exit sleeps (row 12).
import assert from "node:assert/strict";
import { test } from "node:test";
import { eligibility, liveAtStop, needsReclassify } from "../dist/launch/restart.js";
import { endCause } from "../dist/launch/runtime.js";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

async function fixture(t) {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-restart-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const { pipeline } = makePipeline(store, { host: fakeHost() });
  const launch = async () => pipeline.create(createBody(seeded, { provider_options: { argv: ["/bin/sh", "-c", "sleep 60"] } }), "cli");
  return { store, seeded, launch };
}

const exit = (store, session, reason, extra = {}) => store.apply("session.trigger", {
  session_id: session.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason },
  exit: { reason, exit_code: null, signal: null, output_complete: true, tree_clean: true, survivors: [], final_seq: 1, ...extra },
});

test("an OS-stop signal death is reclassified from failed (row 11) to sleeping; a user's stop is not", async (t) => {
  const f = await fixture(t);
  const kimi = await f.launch();
  const stopped = await f.launch();
  const out = await exit(f.store, kimi, "killed", { signal: "SIGTERM" });
  assert.equal(out.row, 11);
  assert.equal(out.state, "failed", "row 11 still labels a signal death failed when it arrives");
  await f.store.apply("session.trigger", { session_id: stopped.session_id, runtime_epoch: 1, trigger: { kind: "terminate_requested" } });
  await exit(f.store, stopped, "terminated", { signal: "SIGTERM" });

  const since = Date.now() - 60_000;
  const list = await f.store.query("restart.candidates", { since });
  const k = list.find((c) => c.session_id === kimi.session_id);
  const s = list.find((c) => c.session_id === stopped.session_id);
  assert.equal(k.state, "failed");
  assert.equal(k.provider, "generic");
  assert.equal(k.task_status, "backlog");
  assert.equal(k.agent_resolution, null);
  assert.equal(k.workspace_state, "ready");
  assert.equal(k.suspend, null);
  assert.equal(s.state, "cancelled");

  // The machine rebooted after the death, which came 0.5 s before kairosd's own stop.
  const ctx = { startedAt: Date.now() + 120_000, bootAt: Date.now() + 60_000, marker: null, stopAt: k.updated_at + 500 };
  assert.equal(liveAtStop(k, ctx), "signal");
  assert.equal(needsReclassify(k, "signal"), true);
  assert.equal(liveAtStop(s, ctx), null, "a stop the user asked for stays cancelled");
  // Without a reboot or a stop marker, a signal death keeps row 11.
  assert.equal(liveAtStop(k, { ...ctx, bootAt: 0 }), null);
  // Long before the stop, it was not live at the stop.
  assert.equal(liveAtStop(k, { ...ctx, stopAt: k.updated_at + 120_000 }), null);

  assert.deepEqual(await f.store.apply("restart.reclassify", { session_id: kimi.session_id, runtime_epoch: 1, cause: "signal", evidence: { boot_at: ctx.bootAt } }), { changed: true });
  assert.deepEqual(await f.store.apply("restart.reclassify", { session_id: kimi.session_id, runtime_epoch: 1, cause: "signal", evidence: {} }), { changed: false }, "once only");
  assert.deepEqual(await f.store.apply("restart.reclassify", { session_id: stopped.session_id, runtime_epoch: 1, cause: "signal", evidence: {} }), { changed: false }, "cancelled is not ours to change");
  const [row] = await f.store.all("SELECT state, ended, exit_json FROM sessions WHERE id = ?", kimi.session_id);
  assert.equal(row.state, "sleeping");
  assert.equal(row.ended, null);
  assert.equal(JSON.parse(row.exit_json).signal, "SIGTERM", "the original exit stays recorded");
  const events = await f.store.all("SELECT type, payload_json FROM events WHERE aggregate_id = ? AND type IN ('session.reclassified', 'session.state_changed') ORDER BY seq DESC LIMIT 2", kimi.session_id);
  assert.deepEqual(events.map((e) => e.type).sort(), ["session.reclassified", "session.state_changed"]);
  const change = JSON.parse(events.find((e) => e.type === "session.state_changed").payload_json);
  assert.equal(change.from, "failed");
  assert.equal(change.to, "sleeping");
  assert.equal(change.reclassified_from_row, 11);
  // After reclassification the session is resumable (state sleeping).
  const [again] = (await f.store.query("restart.candidates", { since })).filter((c) => c.session_id === kimi.session_id);
  assert.equal(again.state, "sleeping");
  assert.deepEqual(eligibility(again, "signal", true, true), { eligible: false, reason: "no_conversation" }, "a generic agent has no provider conversation");
});

test("a host drain near the stop and a host loss at this start were live at the stop", async (t) => {
  const f = await fixture(t);
  const drained = await f.launch();
  const lost = await f.launch();
  await exit(f.store, drained, "host_drain", { signal: "SIGHUP" });
  const startedAt = Date.now();
  await f.store.apply("session.trigger", { session_id: lost.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } });
  const list = await f.store.query("restart.candidates", { since: startedAt - 60_000 });
  const d = list.find((c) => c.session_id === drained.session_id);
  const l = list.find((c) => c.session_id === lost.session_id);
  assert.equal(d.state, "sleeping");
  assert.equal(l.state, "sleeping");
  assert.equal(l.ended, "runtime_lost");
  const ctx = { startedAt, bootAt: startedAt - 1, marker: { at: d.updated_at + 1_000, signal: "SIGTERM", pid: 1 }, stopAt: d.updated_at + 1_000 };
  assert.equal(liveAtStop(d, ctx), "host_drain");
  assert.equal(liveAtStop(l, ctx), "host_lost");
  assert.equal(liveAtStop(l, { ...ctx, startedAt: l.updated_at + 1 }), null, "a host loss from an earlier start is not this stop's");
  assert.equal(needsReclassify(d, "host_drain"), false);
});

test("restart.suspend_record records a live generation only; its terminate exit sleeps through host_drain", async (t) => {
  const f = await fixture(t);
  const live = await f.launch();
  const ended = await f.launch();
  await exit(f.store, ended, "exited", { exit_code: 0 });
  assert.deepEqual(await f.store.apply("restart.suspend_record", { session_id: live.session_id, runtime_epoch: 1, reason: "restart", turn: "mid_turn", command_id: "c1" }), { recorded: true });
  assert.deepEqual(await f.store.apply("restart.suspend_record", { session_id: ended.session_id, runtime_epoch: 1, reason: "restart", turn: "idle", command_id: "c1" }), { recorded: false });
  await assert.rejects(f.store.apply("restart.suspend_record", { session_id: live.session_id, runtime_epoch: 1, reason: "nap", turn: "idle", command_id: "c1" }));
  const liveList = await f.store.query("restart.live");
  assert.deepEqual(liveList.map((r) => r.session_id), [live.session_id]);
  assert.equal(liveList[0].provider, "generic");

  // runtime.ts maps a suspended generation's terminate exit to host_drain: row 12, sleeping.
  await f.store.apply("session.trigger", { session_id: live.session_id, runtime_epoch: 1, trigger: { kind: "terminate_requested" } });
  const out = await f.store.apply("session.trigger", { session_id: live.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "host_drain" }, exit: { reason: "terminated", signal: "SIGTERM" } });
  assert.equal(out.row, 12);
  assert.equal(out.state, "sleeping");
  const [c] = (await f.store.query("restart.candidates", { since: 0 })).filter((x) => x.session_id === live.session_id);
  assert.equal(c.suspend.reason, "restart");
  assert.equal(c.suspend.turn, "mid_turn");
  assert.equal(liveAtStop(c, { startedAt: Date.now(), bootAt: Date.now(), marker: null, stopAt: Date.now() + 5_000 }), "suspended");
  assert.equal(liveAtStop(c, { startedAt: Date.now(), bootAt: Date.now(), marker: null, stopAt: Date.now() + 3_600_000 }), null, "an old suspend is not this stop's");
});

test("KAI-220: restart.candidates reads a sleeping pause from paused_since however old its row; never a restart suspend that way", async (t) => {
  const f = await fixture(t);
  const pausedOne = await f.launch();
  const restartOne = await f.launch();
  for (const [session, reason] of [[pausedOne, "pause"], [restartOne, "restart"]]) {
    assert.deepEqual(await f.store.apply("restart.suspend_record", { session_id: session.session_id, runtime_epoch: 1, reason, turn: "idle", command_id: `c-${reason}` }), { recorded: true });
    await f.store.apply("session.trigger", { session_id: session.session_id, runtime_epoch: 1, trigger: { kind: "terminate_requested" } });
    await f.store.apply("session.trigger", { session_id: session.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "host_drain" }, exit: { reason: "terminated", signal: "SIGTERM" } });
  }
  const later = Date.now() + 3_600_000; // both rows changed before this pass's restart window
  const ids = async (params) => (await f.store.query("restart.candidates", params)).map((c) => c.session_id).filter((id) => id === pausedOne.session_id || id === restartOne.session_id);
  assert.deepEqual(await ids({ since: later }), []);
  assert.deepEqual(await ids({ since: later, paused_since: 0 }), [pausedOne.session_id]);
  assert.deepEqual(await ids({ since: later, paused_since: later }), [], "a pause older than paused_since stays");
  const [c] = (await f.store.query("restart.candidates", { since: later, paused_since: 0 }));
  assert.equal(c.state, "sleeping");
  assert.equal(c.suspend.reason, "pause");
});

test("KAI-220: a user pause is recorded, read back by restart.session and sessions.durable, and is no candidate by age", async (t) => {
  const f = await fixture(t);
  const s = await f.launch();
  assert.equal(await f.store.query("restart.session", { session_id: "01a27bae-20f1-7552-aee5-3807659f0150" }), null);
  const before = await f.store.query("restart.session", { session_id: s.session_id });
  assert.deepEqual([before.live, before.suspend, before.provider, before.runtime_epoch], [true, null, "generic", 1]);
  assert.deepEqual(await f.store.apply("restart.suspend_record", { session_id: s.session_id, runtime_epoch: 1, reason: "user_pause", turn: "question", command_id: "c" }), { recorded: true });
  await f.store.apply("session.trigger", { session_id: s.session_id, runtime_epoch: 1, trigger: { kind: "terminate_requested" } });
  await f.store.apply("session.trigger", { session_id: s.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "host_drain" }, exit: { reason: "terminated", signal: "SIGTERM" } });
  const after = await f.store.query("restart.session", { session_id: s.session_id });
  assert.deepEqual([after.live, after.state, after.suspend], [false, "sleeping", { reason: "user_pause", turn: "question" }]);
  assert.deepEqual(await f.store.query("restart.candidates", { since: Date.now() + 3_600_000, paused_since: 0 }), []);
  const cause = endCause((await f.store.query("sessions.durable")).find((r) => r.session_id === s.session_id));
  assert.deepEqual([cause.reason, cause.by, Math.abs(Date.parse(cause.paused_at) - Date.now()) < 60_000], ["paused", "user", true]);
  assert.equal(endCause({ suspend_json: JSON.stringify({ reason: "pause", at: 0 }) }).by, "kairos");
  assert.equal(endCause({ suspend_json: JSON.stringify({ reason: "restart", at: 0 }) }), null, "a restart suspend resumes by itself");
});

test("restart.last_event_before answers the newest journal write before a time", async (t) => {
  const f = await fixture(t);
  await f.launch();
  const at = await f.store.query("restart.last_event_before", { before: Date.now() + 1 });
  assert.equal(typeof at, "number");
  assert.equal(await f.store.query("restart.last_event_before", { before: 0 }), null);
});
