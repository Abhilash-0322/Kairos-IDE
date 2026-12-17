// KAI-156 lane E: the idle exit's storage half on real storage workers (launch module): session.create
// validates provider_options.idle_exit_minutes; launch.idle_candidates lists only live sessions whose
// launch carries it, with the facts the watcher decides on (state, revision, updated_at, a question,
// pending agent messages); launch.idle_exit records the generation's end once; sessions.durable
// carries it, so the session view's end_cause reads idle_exit; a resume keeps the option.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { adapterBinding, endCause, LaunchRuntime } from "../dist/launch/runtime.js";
import { claudeAdapter, genericAdapter, loadManifest } from "@kairos/providers";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

async function fixture(t) {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-idle-exit-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  return { store, seeded, host, pipeline };
}

const generic = (extra = {}) => ({ argv: ["/bin/sh", "-c", "sleep 60"], ...extra });
const candidates = (store, now = Date.now()) => store.query("launch.idle_candidates", { now });

test("session.create refuses an idle_exit_minutes that is not a whole number of minutes from 0 to 1440", async (t) => {
  const f = await fixture(t);
  for (const bad of [-1, 1.5, 1441, "10", null, true]) {
    assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded, { provider_options: generic({ idle_exit_minutes: bad }) }), "cli")), "E_INVALID_ARGUMENT", JSON.stringify(bad));
  }
  assert.equal(f.host.spawns.length, 0, "a refused option never spawns");
  const ok = await f.pipeline.create(createBody(f.seeded, { provider_options: generic({ idle_exit_minutes: 0 }) }), "cli");
  assert.equal(ok.created, true);
});

test("only launches with the option are candidates; the facts track state, questions and pending messages", async (t) => {
  const f = await fixture(t);
  const idle = await f.pipeline.create(createBody(f.seeded, { provider_options: generic({ idle_exit_minutes: 10 }) }), "cli");
  const plain = await f.pipeline.create(createBody(f.seeded, { provider_options: generic() }), "cli");
  let list = await candidates(f.store);
  assert.deepEqual(list.map((c) => c.session_id), [idle.session_id], "a session without the option never appears");
  assert.equal(plain.created, true);
  const [c] = list;
  assert.equal(c.runtime_epoch, 1);
  assert.equal(c.agent_id, idle.agent_id);
  assert.equal(c.provider, "generic");
  assert.equal(c.idle_exit_minutes, 10);
  assert.equal(c.question, false);
  assert.equal(c.pending_messages, 0);
  assert.equal(c.recorded, false);

  // A turn ends (the status engine's waiting_input): state, revision and updated_at move.
  await f.store.apply("session.trigger", { session_id: idle.session_id, runtime_epoch: 1, trigger: { kind: "status", to: "waiting_input", source: "hook" } });
  [list] = [await candidates(f.store)];
  assert.equal(list[0].state, "waiting_input");
  assert.ok(list[0].revision > c.revision);
  assert.ok(list[0].updated_at >= c.updated_at);

  // A question is not finished work.
  await f.store.sql("UPDATE attention SET reason = 'question' WHERE session_id = ? AND kind = 'waiting_input' AND resolved_at IS NULL", idle.session_id);
  assert.equal((await candidates(f.store))[0].question, true);
  await f.store.sql("UPDATE attention SET reason = NULL WHERE session_id = ?", idle.session_id);

  // `kairos agent message` is a resume schedule: pending (unexpired) or claimed (recently) holds the exit.
  const now = Date.now();
  const row = await f.store.all("SELECT runtime_id FROM sessions WHERE id = ?", idle.session_id);
  const schedule = async (state, extra) => f.store.sql(
    `INSERT INTO schedules (id, action, task_id, title, prompt, provider, fire_at, expires_at, agent_id, session_id, runtime_epoch, runtime_id, state, claimed_at, finished_at, created_at, updated_at)
     VALUES (?, 'resume', ?, 'message', 'go on', 'generic', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    uuidv7(), f.seeded.task_id, Math.min(now, extra.expires_at), extra.expires_at, idle.agent_id, idle.session_id, row[0].runtime_id, state, extra.claimed_at ?? null, extra.finished_at ?? null, now, now);
  await schedule("pending", { expires_at: now - 1 }); // expired before anyone marked it: ignored
  await schedule("completed", { expires_at: now + 60_000, finished_at: now }); // delivered: ignored
  await schedule("claimed", { expires_at: now + 60_000, claimed_at: now - 3 * 3_600_000 }); // a crashed delivery: ignored
  assert.equal((await candidates(f.store, now))[0].pending_messages, 0);
  await schedule("pending", { expires_at: now + 30 * 60_000 });
  assert.equal((await candidates(f.store, now))[0].pending_messages, 1);
  await schedule("claimed", { expires_at: now + 30 * 60_000, claimed_at: now - 1_000 });
  assert.equal((await candidates(f.store, now))[0].pending_messages, 2);

  // Terminating or ended sessions are no candidates.
  await f.store.apply("session.trigger", { session_id: idle.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0, signal: null } });
  assert.deepEqual(await candidates(f.store), []);
});

test("launch.idle_exit records once per generation; the durable row and the session view carry end_cause", async (t) => {
  const f = await fixture(t);
  const s = await f.pipeline.create(createBody(f.seeded, { provider_options: generic({ idle_exit_minutes: 0 }) }), "cli");
  const since = Date.UTC(2026, 11, 6, 22, 0, 0);
  assert.deepEqual(await f.store.apply("launch.idle_exit", { session_id: s.session_id, runtime_epoch: 2, idle_since: since, idle_minutes: 0 }), { recorded: false }, "another generation records nothing");
  assert.deepEqual(await f.store.apply("launch.idle_exit", { session_id: s.session_id, runtime_epoch: 1, idle_since: since, idle_minutes: 0 }), { recorded: true, replayed: false });
  assert.deepEqual(await f.store.apply("launch.idle_exit", { session_id: s.session_id, runtime_epoch: 1, idle_since: since + 5, idle_minutes: 0 }), { recorded: true, replayed: true });
  assert.equal((await candidates(f.store))[0].recorded, true, "a restarted kairosd finishes the exit");
  const events = await f.store.all("SELECT type, payload_json FROM events WHERE aggregate_id = ? AND type = 'session.idle_exit'", s.session_id);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0].payload_json), { session_id: s.session_id, runtime_epoch: 1, idle_since: since, idle_minutes: 0 });

  await f.store.apply("session.trigger", { session_id: s.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0, signal: null } });
  const rows = await f.store.query("sessions.durable");
  const row = rows.find((r) => r.session_id === s.session_id);
  assert.deepEqual(endCause(row), { reason: "idle_exit", idle_minutes: 0, idle_since: "2026-12-06T22:00:00.000Z" });
  const other = await f.pipeline.create(createBody(f.seeded, { provider_options: generic() }), "cli");
  assert.equal(endCause((await f.store.query("sessions.durable")).find((r) => r.session_id === other.session_id)), null);

  // The daemon's durable record (what session.list and session.state show) carries it.
  const published = [];
  const runtime = new LaunchRuntime({ storage: f.store.storage, installId: "install-test", runtimesDir: `${f.store.dir}/runtimes`, supportDir: f.store.dir, socketPath: `${f.store.dir}/run/ksp.sock`, host: async () => f.host.port, publish: (r) => published.push(r), trace: () => {}, newId: uuidv7 });
  const records = await runtime.load();
  assert.deepEqual(records.find((r) => r.session_id === s.session_id).end_cause, { reason: "idle_exit", idle_minutes: 0, idle_since: "2026-12-06T22:00:00.000Z" });
  assert.equal("end_cause" in records.find((r) => r.session_id === other.session_id), false);
});

test("a resume keeps the launch's idle_exit_minutes (only the first prompt is launch-only)", async (t) => {
  const f = await fixture(t);
  const s = await f.pipeline.create(createBody(f.seeded, { provider_options: generic({ idle_exit_minutes: 7 }) }), "cli");
  const source = await f.store.query("launch.resume_source", { session_id: s.session_id });
  assert.equal(source.source.provider_options.idle_exit_minutes, 7);
});

// KAI-166: Settings › Suspend idle agents. kairosd passes the setting's minutes as default_minutes; a
// session launched without its own option takes them only while it waits for input and only when a
// resume continues its conversation (a verified resume by conversation id, a bound conversation, a
// ready workspace). The launch's own option always wins.
test("KAI-166: the idle-suspend setting covers only waiting agents a resume brings back into the same conversation", async (t) => {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-idle-suspend-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const host = fakeHost();
  const CLAUDE_ENTRY = loadManifest().find((e) => e.provider === "claude");
  const claude = { adapter: claudeAdapter, async prepare(input) {
    return { entry: CLAUDE_ENTRY, version: "2.1.337", request: { binary: "/Users/x/.local/bin/claude", runtime_version: "2.1.337", ...(Array.isArray(input.options.argv) ? { argv: input.options.argv } : {}) } };
  } };
  const { pipeline } = makePipeline(store, { host, providers: { claude, generic: adapterBinding(genericAdapter) } });
  const launch = (provider, provider_options) => pipeline.create(createBody(seeded, { provider, provider_options }), "desktop");
  const waiting = (s) => store.apply("session.trigger", { session_id: s.session_id, runtime_epoch: 1, trigger: { kind: "status", to: "waiting_input", source: "hook" } });
  const bind = (s, id) => store.run("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: id });

  const bound = await launch("claude", { start_args: ["first"] });
  await bind(bound, "11111111-1111-4111-8111-111111111111");
  await waiting(bound);
  const unbound = await launch("claude", { start_args: ["first"] });
  await waiting(unbound);
  const busy = await launch("claude", { start_args: ["first"] });
  await bind(busy, "22222222-2222-4222-8222-222222222222");
  const plain = await launch("generic", generic());
  await waiting(plain);
  const own = await launch("generic", generic({ idle_exit_minutes: 5 }));
  await waiting(own);

  const list = async (default_minutes) => (await store.query("launch.idle_candidates", { now: Date.now(), default_minutes }))
    .map((c) => [c.session_id, c.idle_exit_minutes, c.source]).sort();
  const expectOff = [[own.session_id, 5, "launch"]];
  assert.deepEqual(await list(undefined), expectOff, "a kairosd that passes no setting: launches with the option only");
  for (const off of [null, 0, -1, 1.5, "30"]) assert.deepEqual(await list(off), expectOff, `${JSON.stringify(off)} is off`);
  assert.deepEqual(await list(30), [[bound.session_id, 30, "setting"], [own.session_id, 5, "launch"]].sort(),
    "the bound, waiting Claude agent takes the setting; not one without a conversation, a busy one, or a generic command; the launch's own 5 minutes win");

  // A new turn takes it out; the next wait brings it back with the setting's minutes.
  await store.apply("session.trigger", { session_id: bound.session_id, runtime_epoch: 1, trigger: { kind: "activity", source: "hook" } });
  assert.deepEqual(await list(30), [[own.session_id, 5, "launch"]]);
  await waiting(bound);
  assert.deepEqual(await list(30), [[bound.session_id, 30, "setting"], [own.session_id, 5, "launch"]].sort());
});
