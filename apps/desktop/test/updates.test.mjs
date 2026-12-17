// KAI-195: Settings › General › Updates and its title-bar pill. The card always says whether a drain
// is needed, the pill shows only while one is needed or running, Drain now asks first, and Focus no
// longer carries the notice.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { drainState, drainTasks, updatesPill, UpdatesStore } from "../dist/renderer/updates/store.js";
import { DRAIN_WARNING, UpdatesCardView, UpdatesPill } from "../dist/renderer/updates/UpdatesCard.js";

const SHA = (c) => c.repeat(40);
const status = (over = {}) => ({
  available: true, note: null, repository: "/r", target: SHA("f"), last_drain: { commit: SHA("a"), finished: "2026-12-15T02:38:42.847Z" }, drain_owed: true,
  commits: [
    { sha: SHA("b"), subject: "KAI-193: migration 0026", tasks: ["KAI-193"], reasons: ["migrations/0026.sql"] },
    { sha: SHA("c"), subject: "KAI-166/KAI-193: kairos-pty flush", tasks: ["KAI-166", "KAI-193"], reasons: ["services/kairos-pty/src/main.rs"] },
  ],
  job: { running: false, log: null }, checked_at: "2026-12-15T22:03:52.796Z", ...over,
});
const none = (over = {}) => status({ drain_owed: false, commits: [], ...over });
const running = () => none({ job: { running: true, log: "/x/drain.log" } });
const waiting = (ahead = ["KAI-236: iPhone app build"], expected_start = "2026-12-16T23:47:07.000Z") => none({ job: { running: true, log: "/x/drain.log", waiting: true, ahead, expected_start, expected_end: null } });
const view = (over = {}) => ({ status: null, checking: false, unsupported: false, error: null, phase: { kind: "idle" }, ...over });
const noop = () => {};
const card = (v) => renderToStaticMarkup(createElement(UpdatesCardView, { view: v, onCheck: noop, onAsk: noop, onCancel: noop, onDrain: noop }));
const drainButton = (html) => /<button[^>]*updates-drain[^>]*>/.exec(html)?.[0] ?? "";

/** A bridge whose install.status answers come from `answers` in turn (an Error is thrown). */
function fakeBridge(answers, drain = { started: true, reason: null, message: "Drain started.", log: "/x/drain.log" }) {
  const calls = [], listeners = new Set();
  return { calls, emit: (msg) => { for (const l of listeners) l(msg); }, ksp: { onEvent: (l) => { listeners.add(l); return () => listeners.delete(l); }, call: async (type, body) => {
    calls.push({ type, body });
    if (type === "install.drain") return drain;
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  } } };
}
const coded = (code) => Object.assign(new Error(code), { code });

test("each answer maps to one state, and only a needed or running drain shows the pill", () => {
  const cases = [
    [view(), "checking", null],
    [view({ unsupported: true }), "unsupported", null],
    [view({ error: "timed out" }), "unknown", null],
    [view({ status: none() }), "none", null],
    [view({ status: none({ available: false, note: "No installed receipt." }) }), "unknown", null],
    [view({ status: none({ last_drain: null, note: "what a drain owes is unknown" }) }), "unknown", null],
    [view({ status: status() }), "needed", { text: "Drain needed · 2", tone: "attention" }],
    [view({ status: waiting() }), "waiting", { text: "Drain waiting", tone: "busy" }],
    [view({ status: running() }), "running", { text: "Drain running", tone: "busy" }],
  ];
  for (const [v, state, pill] of cases) { assert.equal(drainState(v), state); assert.deepEqual(updatesPill(v), pill, state); }
  assert.deepEqual(drainTasks(status()), ["KAI-193", "KAI-166"]);
});

test("with nothing owed the card still says so, with the last drain and a disabled Drain now", () => {
  const html = card(view({ status: none() }));
  assert.match(html, /aria-label="Updates"/);
  assert.match(html, /No drain needed/);
  assert.match(html, /<dt>Last drain<\/dt><dd>aaaaaaaa, /);
  assert.match(html, /<dt>Latest main<\/dt><dd>ffffffff</);
  assert.match(html, /<dt>Checked<\/dt>/);
  assert.match(drainButton(html), /disabled/);
  assert.match(html, />Check again</);
});

test("a needed drain lists its commits; Drain now asks first; a refusal shows its reason", () => {
  const html = card(view({ status: status() }));
  assert.match(html, /Drain needed/);
  assert.match(html, /2 commits are waiting for a drain: KAI-193, KAI-166\./);
  assert.match(html, /bbbbbbbb<\/code> KAI-193: migration 0026/);
  assert.doesNotMatch(drainButton(html), /disabled/);
  assert.doesNotMatch(html, /class="danger"/);
  const confirm = card(view({ status: status(), phase: { kind: "confirm" } }));
  assert.ok(confirm.includes(DRAIN_WARNING));
  assert.match(confirm, /class="danger"[^>]*>Drain now</);
  assert.match(card(view({ status: none(), phase: { kind: "refused", message: "Nothing since the last drain needs one." } })), /Nothing since the last drain needs one\./);
});

test("a running drain shows its log and cannot be started again; unreadable and old services say why", () => {
  const html = card(view({ status: running() }));
  assert.match(html, /Drain running/);
  assert.match(html, /\/x\/drain\.log/);
  assert.match(drainButton(html), /disabled/);
  assert.match(card(view({ unsupported: true })), /too old to report it/);
  assert.match(card(view({ status: none({ available: false, note: "No installed receipt." }) })), /Cannot tell whether a drain is needed.*No installed receipt\./);
});

test("the store reads once and on window focus, never on a timer, and Check again asks for a fresh answer", async () => {
  const bridge = fakeBridge([none(), status()]);
  const store = new UpdatesStore(bridge);
  const target = new EventTarget();
  const stop = store.start(target);
  await new Promise(setImmediate);
  assert.equal(drainState(store.current), "none");
  target.dispatchEvent(new Event("focus"));
  await new Promise(setImmediate);
  assert.equal(drainState(store.current), "needed", "a drain merged while the window was away shows on return");
  await store.refresh(0);
  assert.deepEqual(bridge.calls.map((c) => c.body), [{}, {}, { max_age_ms: 0 }]);
  stop();
  target.dispatchEvent(new Event("focus"));
  assert.equal(bridge.calls.length, 3);
});

test("an older service is unsupported, and another failure keeps the last answer", async () => {
  const old = new UpdatesStore(fakeBridge([coded("E_UNKNOWN_TYPE")]));
  await old.refresh();
  assert.equal(drainState(old.current), "unsupported");
  const flaky = new UpdatesStore(fakeBridge([status(), coded("E_TIMEOUT")]));
  await flaky.refresh();
  await flaky.refresh();
  assert.equal(drainState(flaky.current), "needed");
  assert.equal(flaky.current.error, "E_TIMEOUT");
});

test("Drain now sends the target it showed, then follows the job until it ends", async () => {
  const bridge = fakeBridge([status(), running(), none()]);
  const store = new UpdatesStore(bridge);
  await store.refresh();
  store.ask();
  assert.ok(!bridge.calls.some((c) => c.type === "install.drain"), "asking does not drain");
  await store.drain();
  await new Promise(setImmediate);
  const sent = bridge.calls.filter((c) => c.type === "install.drain");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.expected, SHA("f"));
  assert.equal(drainState(store.current), "running");
  await store.refresh();
  assert.equal(store.current.phase.kind, "idle");
  assert.equal(drainState(store.current), "none");
});

test("the pill renders from the store, and the Focus rail has no drain notice", async () => {
  const store = new UpdatesStore(fakeBridge([status()]));
  const pill = () => renderToStaticMarkup(createElement(UpdatesPill, { store, onOpen: noop }));
  assert.equal(pill(), "");
  await store.refresh();
  assert.match(pill(), /Drain needed · 2/);
  assert.doesNotMatch(readFileSync(new URL("../src/renderer/queue/QueueRail.tsx", import.meta.url), "utf8"), /drain/i);
});

// KAI-246: pressing Drain now queues it behind other heavy builds; the card must not call that running.
test("a queued drain says it waits, for what, and when; agents keep working", () => {
  const html = card(view({ status: waiting() }));
  assert.match(html, /Drain waiting its turn/);
  assert.match(html, /Agents keep working until it starts\. It runs after KAI-236: iPhone app build, around /);
  assert.match(drainButton(html), /disabled/);
  assert.match(card(view({ status: waiting(["a", "b", "c"], null) })), /It runs after a and 2 more\. The Schedule/);
});

test("while a drain job exists a build-queue event rereads the status; otherwise it does not", async () => {
  const event = (type) => ({ kind: "event", load_id: "l1", event: { type: "event", body: { type, aggregate_type: "build_queue", payload: {} } } });
  const bridge = fakeBridge([none(), waiting(), running()]);
  const store = new UpdatesStore(bridge);
  const stop = store.start(new EventTarget());
  await new Promise(setImmediate);
  bridge.emit(event("schedule.updated"));
  assert.equal(bridge.calls.length, 1, "no drain job, no reread");
  await store.refresh();
  assert.equal(drainState(store.current), "waiting");
  bridge.emit(event("task.updated"));
  assert.equal(bridge.calls.length, 2);
  bridge.emit(event("schedule.updated"));
  await new Promise(setImmediate);
  assert.equal(drainState(store.current), "running", "its turn came");
  stop();
  bridge.emit(event("schedule.updated"));
  assert.equal(bridge.calls.length, 3);
});
