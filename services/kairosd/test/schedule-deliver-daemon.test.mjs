// KAI-128 lane 5 (M8 section 3.7, lane 1 addendum decision 4): kairosd's own scheduled-prompt
// writer through a real in-process kairosd on the scripted fake host (fixtures/tail-host.mjs, which
// logs each lease.set and each input frame it accepts). A desktop view holds the writer lease; the
// delivery takes it over (one durable session.lease_taken audit naming holder kairosd and view
// kairosd-schedule:<schedule_id>), writes the bracketed paste and then Enter as consecutive host
// input_seq frames at the new lease_gen, and releases the lease, so the desktop acquires again with
// takeover: false. A target refused right before the first byte writes nothing and takes nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../dist/daemon.js";
import { bracketedPaste } from "../dist/schedule/deliver.js";
import { client, socketPath, tempSupport, trackHost } from "./helpers.mjs";

const TAIL_HOST = fileURLToPath(new URL("./fixtures/tail-host.mjs", import.meta.url));
const SCHEDULE_ID = "0190c2a4-0000-7000-8000-00000000abcd";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, read, ms = 5_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

async function boot(t) {
  // Registered first, so kairosd stops before the support folder's cleanup removes its log.
  let daemon = null;
  t.after(async () => {
    if (daemon === null) return;
    daemon.stop();
    await daemon.stopped;
  });
  const support = tempSupport(t);
  const hostLog = join(support, "..", "host.jsonl");
  const previous = process.env.GATE_HOST_LOG;
  process.env.GATE_HOST_LOG = hostLog; // Inherited by the host kairosd spawns.
  t.after(() => {
    if (previous === undefined) delete process.env.GATE_HOST_LOG;
    else process.env.GATE_HOST_LOG = previous;
  });
  const host = {};
  trackHost(t, host);
  let deliver = null;
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", hostBin: TAIL_HOST, strictKsp: true, testNoContextWatch: true,
    echo: (line) => { const e = JSON.parse(line); if (e.event === "host.start") host.pid = e.pid; },
    testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false },
    testDeliverPrompt: (fn) => { deliver = fn; },
  });
  const token = client.readToken(support);
  const connect = async (role = "desktop") => {
    const c = await client.connect(socketPath(support));
    t.after(() => c.close());
    const hello = await c.request("hello", client.helloBody(token, { role, capabilities: ["terminal.stream", "event.push"] }));
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
    return c;
  };
  await waitFor("ready kairosd", () => deliver !== null, 15_000);
  const log = () => {
    try {
      return readFileSync(hostLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { deliver: () => deliver, connect, log };
}

async function session(desktop, id) {
  let created;
  for (let i = 0; i < 100; i += 1) {
    created = await desktop.request("session.create", { command_id: `deliver-${id}`, argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-128", agent_id: `deliver-${id}`, resume_argv: null });
    if (created.ok || created.error.code !== "E_HOST_LOST") break;
    await sleep(50); // The host link attaches just after ready.
  }
  assert.equal(created.ok, true, JSON.stringify(created.error));
  return { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
}

test("a scheduled delivery takes the lease over (audited), writes paste then Enter in order, and releases it", { timeout: 60_000 }, async (t) => {
  const d = await boot(t);
  const desktop = await d.connect();
  const watcher = await d.connect();
  assert.equal((await watcher.request("event.subscribe", { after: null, types: null })).ok, true);
  const key = await session(desktop, "a");
  const held = await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: false });
  assert.equal(held.ok, true, JSON.stringify(held.error));

  let authorized = 0;
  const result = await d.deliver()(key, "Continue the review.\nThen report.", {
    scheduleId: SCHEDULE_ID, ready: async () => true, authorize: async () => { authorized += 1; return null; }, readyTimeoutMs: 15_000,
  });
  assert.deepEqual(result, { outcome: "sent" });
  assert.equal(authorized, 2);

  const id = `${key.session_id}/${key.runtime_epoch}`;
  const gen = held.body.lease_gen + 1;
  const inputs = d.log().filter((e) => e.type === "input" && e.key === id);
  assert.deepEqual(inputs.map((e) => e.payload), [bracketedPaste("Continue the review.\nThen report."), "\r"]);
  assert.equal(inputs[1].position, inputs[0].position + 1, "consecutive host input_seq: one stream, in order");
  assert.ok(inputs.every((e) => e.lease_gen === gen), "written at the generation kairosd took");
  const sets = d.log().filter((e) => e.type === "lease.set" && e.key === id).map((e) => e.lease_gen);
  assert.deepEqual(sets, [held.body.lease_gen, gen], "the takeover was applied on the host before any input");

  const taken = (await waitFor("session.lease_taken", () => {
    const rows = watcher.events.filter((e) => e.type === "event" && e.body.type === "session.lease_taken" && e.body.aggregate_id === key.session_id);
    return rows.length > 0 ? rows : null;
  })).map((e) => e.body.payload);
  assert.equal(taken.length, 1);
  assert.deepEqual(taken[0].holder, { view_id: `kairosd-schedule:${SCHEDULE_ID}`, role: "kairosd", connection: null });
  assert.equal(taken[0].displaced.view_id, "pane-1");
  assert.equal(taken[0].displaced.role, "desktop");
  assert.equal(taken[0].lease_gen, gen);

  // Released: the displaced pane acquires again without a takeover, fencing the writer's generation.
  const again = await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: false });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.equal(again.body.lease_gen, gen + 1);
  await sleep(200);
  assert.equal(watcher.events.filter((e) => e.type === "event" && e.body.type === "session.lease_taken" && e.body.aggregate_id === key.session_id).length, 1, "re-acquiring a released lease is no takeover");
});

test("a target refused right before the first byte writes nothing; a refusal before the lease takes nothing", { timeout: 60_000 }, async (t) => {
  const d = await boot(t);
  const desktop = await d.connect();
  const key = await session(desktop, "b");
  const held = await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: false });
  assert.equal(held.ok, true);
  const id = `${key.session_id}/${key.runtime_epoch}`;

  const stale = await d.deliver()(key, "hello", { scheduleId: SCHEDULE_ID, ready: async () => true, authorize: async () => "the session is not live (exited).", readyTimeoutMs: 1_000 });
  assert.deepEqual(stale, { outcome: "not_sent", reason: "the session is not live (exited)." });
  assert.deepEqual(d.log().filter((e) => e.type === "lease.set" && e.key === id).map((e) => e.lease_gen), [held.body.lease_gen], "no takeover");
  assert.equal((await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: false })).body.lease_gen, held.body.lease_gen, "the pane still holds it");

  let n = 0;
  const late = await d.deliver()(key, "hello", { scheduleId: SCHEDULE_ID, ready: async () => true, authorize: async () => (++n === 1 ? null : "agent x is archived."), readyTimeoutMs: 1_000 });
  assert.deepEqual(late, { outcome: "not_sent", reason: "agent x is archived." });
  assert.equal(d.log().filter((e) => e.type === "input" && e.key === id).length, 0, "no byte");
  const after = await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: false });
  assert.equal(after.ok, true, "released: no takeover needed");

  const notReady = await d.deliver()(key, "hello", { scheduleId: SCHEDULE_ID, ready: async () => false, authorize: async () => null, readyTimeoutMs: 600 });
  assert.deepEqual(notReady, { outcome: "not_sent", reason: "the agent was not ready for input." });
  assert.equal(d.log().filter((e) => e.type === "input" && e.key === id).length, 0);
});

test("two deliveries to one session: the second starts after the first one's Enter; another session and a person do not wait", { timeout: 60_000 }, async (t) => {
  const d = await boot(t);
  const desktop = await d.connect();
  const [key, other] = [await session(desktop, "c"), await session(desktop, "d")];
  const inputs = (k) => d.log().filter((e) => e.type === "input" && e.key === `${k.session_id}/${k.runtime_epoch}`).map((e) => e.payload);
  const send = (k, text, enterGapMs) => d.deliver()(k, text, { scheduleId: `one-${text}`, ready: async () => true, authorize: async () => null, readyTimeoutMs: 1_000, enterGapMs });

  // The second delivery arrives between the first one's paste and its Enter, as a role notice and a message did.
  const first = send(key, "first", 1_500);
  await waitFor("the first paste", () => inputs(key).length === 1);
  const second = send(key, "second", 50);
  assert.deepEqual(await send(other, "elsewhere", 50), { outcome: "sent" });
  assert.deepEqual(inputs(key), [bracketedPaste("first")], "the other session finished while this one was between paste and Enter");
  assert.deepEqual(await Promise.all([first, second]), [{ outcome: "sent" }, { outcome: "sent" }]);
  assert.deepEqual(inputs(key), [bracketedPaste("first"), "\r", bracketedPaste("second"), "\r"], "one Enter for each text");

  // A person who takes the terminal during a delivery gets it at once, and the next delivery still runs.
  const interrupted = send(key, "third", 1_500);
  await waitFor("the third paste", () => inputs(key).length === 5);
  const waiting = send(key, "fourth", 50);
  const person = await desktop.request("lease.acquire", { ...key, view_id: "pane-1", takeover: true });
  assert.equal(person.ok, true, JSON.stringify(person.error));
  assert.deepEqual(inputs(key).slice(4), [bracketedPaste("third")], "the person did not wait for the delivery");
  assert.equal((await interrupted).outcome, "unknown");
  assert.deepEqual(await waiting, { outcome: "sent" });
});
