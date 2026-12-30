// KAI-240 (M8 section 3.7, Undelivered messages): a message's sender hears that it did not arrive.
// The schedule service over real storage with an injected clock, and the teller over the same store
// with a fake writer: one line for several, never a line about a line, restarts, a person or a gone
// sender in the app, and migration 0035 on a database that already holds messages.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NOTIFY_CHANNELS, NOTIFY_DEFAULTS, channelsFor } from "@kairos/domain/notifications";
import { DEFAULT_MIGRATIONS_DIR, uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";
import { UndeliveredTeller, undeliveredLine } from "../dist/schedule/undelivered.js";

const MIGRATION = "0035-schedule-sender.sql";
const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const MIN = 60_000;
const SECRET = "the message text";
const iso = (ms) => new Date(ms).toISOString();
const timeout = { timeout: 60_000 };

async function boot(t, { deliver = async () => ({ outcome: "not_sent", reason: "the agent was not ready for input." }) } = {}) {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  const f = { store, clock: T0, deliver, typed: [], busy: new Set(), unseen: new Set(), unreadable: new Set(), write: null };
  const makeService = () => createScheduleService({ storage: store.storage, now: () => f.clock, timers: false, createSession: async () => ({}), deliver: (r) => f.deliver(r) });
  f.service = makeService();
  f.restart = async () => { await f.service.close(); f.service = makeService(); await f.service.start(); await f.service.idle(); f.teller = makeTeller(); };
  const makeTeller = () => new UndeliveredTeller({
    owed: () => store.query("schedule.undelivered", { now: f.clock }),
    unseen: async (agent_id) => { if (f.unreadable.has(agent_id)) throw new Error("bad launch record"); return f.unseen.has(agent_id); },
    live: (agent_id) => store.query("schedule.live_session", { agent_id }),
    type: async (sender, text, authorize, starting) => {
      if (f.busy.has(sender.agent_id)) return { outcome: "not_sent", reason: "busy" };
      const before = await authorize();
      if (before !== null) return { outcome: "not_sent", reason: before };
      await starting();
      if (f.write !== null) return f.write(sender, text, authorize);
      f.typed.push([sender.agent_id, text]);
      return { outcome: "sent" };
    },
    told: (ids, at, undo) => store.apply("schedule.undelivered_told", { ids, at, undo }),
    notice: (task_id, ids, title, lines, at) => store.apply("schedule.undelivered_notice", { task_id, ids, title, lines, at }),
    now: () => f.clock, timer: () => () => {}, trace: (event, fields) => { if (/failed/.test(event)) throw new Error(JSON.stringify({ event, ...fields })); },
  }, { zone: "UTC" });
  f.teller = makeTeller();
  t.after(async () => { f.teller.stop(); await f.service.close(); await store.close(); });
  ({ tasks: [f.task, f.otherTask] } = await seed(store, { tasks: 2 }));
  f.agent = async (title, task = f.task, provider = "claude") => {
    const session = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider, title });
    await toRunning(store, session);
    return { id: session.agent_id, session, task };
  };
  f.send = async (from, to, extra = {}, role = "cli") => (await f.service.add({ command_id: uuidv7(f.clock), schedule: {
    action: "resume", task_id: to.task.task_id, agent_id: to.id, title: "Message", prompt: SECRET, fire_at: iso(f.clock), expires_at: iso(f.clock + 30 * MIN),
    ...(from === null ? {} : { sender_session_id: from.session.session_id }), ...extra,
  } }, role)).schedule.id;
  f.expire = async () => { await f.service.runDue(); f.clock += 31 * MIN; await f.service.runDue(); };
  f.notices = () => store.all("SELECT * FROM attention WHERE kind = 'requested' AND reason = 'notify' ORDER BY raised_at, id");
  f.rows = () => store.all("SELECT id, state, sender_agent_id, sender_told_at FROM schedules ORDER BY id");
  return f;
}

test("several undelivered messages become one line to their sender, without their text, and nothing is said about the line", timeout, async (t) => {
  const f = await boot(t);
  const sender = await f.agent("Sender");
  const receivers = [];
  for (const name of ["One", "Two", "Three", "Four", "Five"]) receivers.push(await f.agent(name));
  for (const r of receivers) await f.send(sender, r);
  await f.expire();
  assert.deepEqual((await f.rows()).map((r) => r.state), Array(5).fill("expired"));
  f.busy.add(sender.id);
  await f.teller.sweep();
  assert.deepEqual([f.typed.length, (await f.notices()).length], [0, 0], "a busy sender hears later, not in the app");
  f.busy.clear();
  await Promise.all([f.teller.sweep(), f.teller.sweep()]);
  assert.equal(f.typed.length, 1);
  const [[to, line]] = f.typed;
  assert.equal(to, sender.id);
  const at = iso(T0).slice(0, 16).replace("T", " ");
  const why = "the agent was not ready for input before the latest delivery time";
  assert.equal(line, `Kairos: 5 messages you sent did not arrive: to "One" (${at}): ${why}; to "Two" (${at}): ${why}; to "Three" (${at}): ${why}; and 2 more. Kairos does not send them again. This line needs no answer.`);
  assert.ok(!line.includes(SECRET) && !line.includes("\n"));
  f.clock += 5 * MIN;
  await f.service.runDue();
  await f.teller.sweep();
  assert.deepEqual([f.typed.length, (await f.rows()).length, (await f.notices()).length], [1, 5, 0], "the line left no schedule and is not itself reported");
});

test("a sender hears at most one line a minute, and two agents that miss each other's messages hear once each", timeout, async (t) => {
  const f = await boot(t);
  const [a, b] = [await f.agent("A"), await f.agent("B")];
  await f.send(a, b);
  await f.send(b, a);
  await f.expire();
  await f.teller.sweep();
  assert.deepEqual(f.typed.map(([id]) => id).sort(), [a.id, b.id].sort());
  f.deliver = async () => ({ outcome: "not_sent", reason: "the session is gone." });
  await f.send(a, b);
  await f.service.runDue();
  f.clock += 30_000;
  await f.teller.sweep();
  assert.equal(f.typed.length, 2, "within the minute it waits");
  f.clock += 31_000;
  await f.teller.sweep();
  assert.equal(f.typed.length, 3);
  assert.match(f.typed[2][1], /^Kairos: a message you sent did not arrive: to "B" .*: the session is gone\. Kairos does not send it again\./);
});

test("an unclear delivery says the message may have arrived, only after a minute, and also after a restart", timeout, async (t) => {
  const f = await boot(t, { deliver: async (r) => { await r.starting(); return { outcome: "unknown", reason: "no ack" }; } });
  const [a, b] = [await f.agent("A"), await f.agent("B")];
  await f.send(a, b);
  await f.service.runDue();
  await f.teller.sweep();
  assert.equal(f.typed.length, 0, "it may still be on its way");
  await f.restart();
  f.clock += MIN;
  await f.teller.sweep();
  assert.equal(f.typed.length, 1);
  assert.match(f.typed[0][1], /a message you sent may not have arrived: to "B" .*: it may have arrived, so check before you send it again\./);
  await f.restart();
  f.clock += 5 * MIN;
  await f.teller.sweep();
  assert.equal(f.typed.length, 1, "a restart does not say it twice");
  assert.equal((await f.rows())[0].state, "claimed", "the message itself is never sent again");
});

test("a line that was not typed after all is said later; one that may have been is not repeated", timeout, async (t) => {
  const f = await boot(t);
  const [a, b] = [await f.agent("A"), await f.agent("B")];
  await f.send(a, b);
  await f.expire();
  f.write = async () => ({ outcome: "not_sent", reason: "a key was pressed" });
  await f.teller.sweep();
  assert.equal((await f.rows())[0].sender_told_at, null);
  f.write = async (sender, text) => { f.typed.push([sender.id, text]); return { outcome: "unknown", reason: "no ack" }; };
  await f.teller.sweep();
  f.clock += 5 * MIN;
  await f.teller.sweep();
  assert.equal(f.typed.length, 1);
});

test("a person, a gone sender, and a sender on another Mac are told in the app: one quiet notice per task, updated in place", timeout, async (t) => {
  const f = await boot(t);
  const [receiver, gone, elsewhere] = [await f.agent("Receiver"), await f.agent("Gone"), await f.agent("Elsewhere", f.otherTask)];
  const peer = { session: { session_id: uuidv7() } };
  await f.send(null, receiver);
  await f.send(gone, receiver);
  await f.send(peer, receiver, {}, "peer");
  await f.send(null, elsewhere);
  await trigger(f.store, gone.session, { kind: "exit", reason: "exited" });
  await f.expire();
  await f.teller.sweep();
  assert.equal(f.typed.length, 0);
  const notices = await f.notices();
  assert.deepEqual(notices.map((n) => n.task_id).sort(), [f.task.task_id, f.otherTask.task_id].sort());
  const first = notices.find((n) => n.task_id === f.task.task_id);
  const body = JSON.parse(first.notice_json).body.split("\n");
  assert.deepEqual(body.map((l) => l.replace(/ \(.*/, "")).sort(), ['Message from "Gone" to "Receiver"', 'Message to "Receiver"', 'Message to "Receiver"']);
  assert.ok(!first.notice_json.includes(SECRET) && !first.summary.includes(SECRET));
  assert.deepEqual(channelsFor(first, Object.fromEntries(Object.entries(NOTIFY_DEFAULTS).map(([k, v]) => [k, typeof v === "boolean" ? true : v]))), [], `no ${NOTIFY_CHANNELS.join(", ")}`);

  // Seen, then one more: the same notice, new again, newest first.
  assert.equal((await f.store.run("attention.notice_view", { attention_id: first.id }, { client_role: "desktop" })).updated_count, 1);
  assert.equal(typeof JSON.parse((await f.notices()).find((n) => n.id === first.id).notice_json).viewed_at, "string");
  await f.send(null, receiver);
  await f.expire();
  await f.teller.sweep();
  const again = (await f.notices()).filter((n) => n.task_id === f.task.task_id);
  assert.deepEqual(again.map((n) => [n.id, n.raise_count]), [[first.id, 2]]);
  const notice = JSON.parse(again[0].notice_json);
  assert.deepEqual([notice.body.split("\n").length, notice.viewed_at], [4, undefined]);
  assert.match(notice.body, /^Message to "Receiver" /);
  await f.teller.sweep();
  assert.equal((await f.notices()).length, 2, "each message is told once");
});

test("a live sender that cannot take a line is told in the app: a shell, even one that waits for input, and an agent without Kairos's hooks", timeout, async (t) => {
  const f = await boot(t);
  const [shell, hookless, receiver] = [await f.agent("Shell", f.task, "generic"), await f.agent("Hookless"), await f.agent("Receiver")];
  f.unseen.add(hookless.id);
  await f.store.sql("UPDATE sessions SET state = 'waiting_input' WHERE agent_id = ?", shell.id);
  await f.send(shell, receiver);
  await f.send(hookless, receiver);
  await f.expire();
  await f.teller.sweep();
  assert.deepEqual(f.typed, [], "nothing is ever typed into a shell");
  const notices = await f.notices();
  assert.equal(notices.length, 1);
  assert.deepEqual(JSON.parse(notices[0].notice_json).body.split("\n").map((l) => l.replace(/ \(.*/, "")).sort(), ['Message from "Hookless" to "Receiver"', 'Message from "Shell" to "Receiver"']);
  assert.ok((await f.rows()).every((r) => r.sender_told_at !== null));
});

test("a hooks check that fails for one sender stops nobody's line, and that sender gets one too", timeout, async (t) => {
  const f = await boot(t);
  const [odd, fine, receiver] = [await f.agent("Odd"), await f.agent("Fine"), await f.agent("Receiver")];
  f.unreadable.add(odd.id);
  for (const from of [odd, fine, null]) await f.send(from, receiver);
  await f.expire();
  await f.teller.sweep();
  assert.deepEqual(f.typed.map(([id]) => id).sort(), [odd.id, fine.id].sort());
  assert.equal((await f.notices()).length, 1, "the person's message shows in the app");
});

test("after a start, a sender that may still be resumed gets two minutes before the app is told instead", timeout, async (t) => {
  const f = await boot(t);
  const [gone, receiver] = [await f.agent("Gone"), await f.agent("Receiver")];
  await f.send(gone, receiver);
  await trigger(f.store, gone.session, { kind: "exit", reason: "exited" });
  await f.expire();
  f.teller.start();
  await f.teller.sweep();
  assert.equal((await f.notices()).length, 0);
  f.clock += 2 * MIN;
  await f.teller.sweep();
  assert.deepEqual([(await f.notices()).length, f.typed.length], [1, 0]);
});

test("what is not reported: delivered and cancelled messages; a paired device cannot name a sender", timeout, async (t) => {
  const f = await boot(t, { deliver: async () => ({ outcome: "sent" }) });
  const [a, b] = [await f.agent("A"), await f.agent("B")];
  await f.send(a, b);
  await f.service.runDue();
  const id = await f.send(a, b, { fire_at: iso(f.clock + MIN) });
  await f.service.cancel({ command_id: uuidv7(f.clock), schedule_id: id }, "cli");
  f.clock += 60 * MIN;
  await f.teller.sweep();
  assert.deepEqual([f.typed.length, (await f.notices()).length], [0, 0]);
  await f.send(a, b, {}, "remote");
  await f.send({ session: { session_id: uuidv7() } }, b);
  assert.deepEqual((await f.rows()).map((r) => r.sender_agent_id).sort(), [a.id, null, null].sort(), "neither a device's nor an unknown session addresses an agent");
});

test("migration 0035 keeps old messages as they are, and nobody hears about them", timeout, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes(MIGRATION));
  const before = mkdtempSync(join(tmpdir(), "kairos-pre-0035-"));
  t.after(() => rmSync(before, { recursive: true, force: true }));
  for (const f of shipped.filter((name) => name < MIGRATION)) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [SCHEDULE_HANDLER_MODULE] });
  const { tasks: [task] } = await seed(old);
  const session = await old.run("session.create", { task_id: task.task_id, agent_id: null, provider: "claude" });
  await toRunning(old, session);
  const columns = (db) => db.all("SELECT name FROM pragma_table_info('schedules')").then((r) => r.map((c) => c.name));
  const kept = await columns(old);
  const insert = (id, action, state, extra) => {
    const row = { id, action, task_id: task.task_id, title: "Old", prompt: "Old", provider: "claude", fire_at: T0, state, created_at: T0, updated_at: T0, ...extra };
    return old.sql(`INSERT INTO schedules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
  };
  const target = { expires_at: T0, agent_id: session.agent_id, session_id: session.session_id, runtime_epoch: session.runtime_epoch, runtime_id: "r" };
  for (const state of ["expired", "failed", "completed"]) await insert(uuidv7(), "resume", state, { ...target, finished_at: T0 });
  await insert(uuidv7(), "resume", "claimed", { ...target, claimed_at: T0, outcome_detail: "Delivery was claimed, but the final submission outcome is unknown. It will not retry." });
  await insert(uuidv7(), "resume", "pending", target);
  await insert(uuidv7(), "launch", "pending", { provider_options_json: "{}" });
  const read = (db) => db.all(`SELECT ${kept.join(", ")} FROM schedules ORDER BY id`);
  const rows = await read(old);
  assert.equal(rows.length, 6);
  await old.close({ keep: true });

  const store = await openIdentityStore({ supportDir: old.dir, modules: [SCHEDULE_HANDLER_MODULE] });
  t.after(() => store.close());
  assert.deepEqual((await columns(store)).filter((c) => !kept.includes(c)), ["sender_agent_id", "sender_told_at"]);
  assert.deepEqual(await read(store), rows);
  assert.deepEqual((await store.all("SELECT action, sender_agent_id, sender_told_at FROM schedules ORDER BY id")).map((r) => [r.action, r.sender_agent_id, r.sender_told_at]),
    [...Array(5).fill(["resume", null, 0]), ["launch", null, null]]);
  assert.deepEqual(await store.query("schedule.undelivered", { now: T0 + 60 * MIN }), { rows: [], senders: [] });
  await assert.rejects(store.sql("UPDATE schedules SET sender_agent_id = 'x' WHERE action = 'launch'"), /CHECK constraint/);
});

test("a title cannot break the line, and an agent without one is named by its ID", () => {
  const row = { id: "1", task_id: "t", agent_id: "agent-1", agent_title: "Two\nlines  here", sender_agent_id: "s", sender_title: null, created_at: T0, state: "failed", outcome_detail: null };
  assert.match(undeliveredLine([row], "UTC"), /to "Two lines here" \(.*\): it was not sent\./);
  assert.match(undeliveredLine([{ ...row, agent_title: null }], "UTC"), /to agent agent-1 \(/);
});
