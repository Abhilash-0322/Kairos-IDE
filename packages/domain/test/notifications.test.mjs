// KAI-118, M20 device delivery rules (pure): event classes, preferences and their defaults, the
// notification text (KAI-105 words, rule 4's evidence, joinDisplayParts separators: M20-C14), and
// FloodGate's exactly-once delivery under floods.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  FloodGate,
  NOTIFY_CHANNELS,
  NOTIFY_CLASSES,
  NOTIFY_DEFAULTS,
  channelsFor,
  emailMessage,
  floodText,
  imessageText,
  notificationText,
  notifyClassOf,
  notifyContextFrom,
  notifyKey,
  notifySettingProblem,
  readNotifySettings,
} from "../dist/notifications.js";

const record = (kind, extra = {}) => ({
  attention_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194", scope: "agent", agent_id: "a1", task_id: "t1",
  kind, reason: null, summary: "", source: "hook", raised_at: "2026-12-02T21:00:00.000Z", ...extra,
});

test("every attention kind falls in exactly one event class", () => {
  const cases = [
    [{ kind: "completed", reason: null }, "completed"],
    [{ kind: "waiting_approval", reason: null }, "blocked"],
    [{ kind: "blocked", reason: null }, "blocked"],
    [{ kind: "failed", reason: null }, "blocked"],
    [{ kind: "waiting_input", reason: "question" }, "blocked"],
    [{ kind: "waiting_input", reason: null }, "idle"],
    [{ kind: "requested", reason: "other" }, "requested"],
    [{ kind: "runtime_fault", reason: "runtime_lost" }, "requested"],
  ];
  for (const [r, cls] of cases) assert.equal(notifyClassOf(r), cls, JSON.stringify(r));
});

test("defaults: the OS channel is on for completed, blocked, and idle; email and iMessage never fire unconfigured", () => {
  for (const cls of NOTIFY_CLASSES) {
    assert.equal(NOTIFY_DEFAULTS[notifyKey(cls, "os")], cls !== "requested");
    assert.equal(NOTIFY_DEFAULTS[notifyKey(cls, "email")], false);
    assert.equal(NOTIFY_DEFAULTS[notifyKey(cls, "imessage")], false);
  }
  assert.deepEqual(channelsFor(record("completed"), NOTIFY_DEFAULTS), ["os"]);
  assert.deepEqual(channelsFor(record("requested"), NOTIFY_DEFAULTS), []);
  // A toggle without an address still sends nothing: nothing leaves the machine until configured.
  const toggledOnly = { ...NOTIFY_DEFAULTS, [notifyKey("completed", "email")]: true, [notifyKey("completed", "imessage")]: true };
  assert.deepEqual(channelsFor(record("completed"), toggledOnly), ["os"]);
  const configured = { ...toggledOnly, "notify.email.to": "me@example.com", "notify.email.host": "smtp.example.com", "notify.imessage.to": "+15555550123" };
  assert.deepEqual(channelsFor(record("completed"), configured), ["os", "email", "imessage"]);
  assert.deepEqual(channelsFor(record("completed"), { ...configured, "notify.enabled": false }), [], "the master switch silences every channel");
});

test("settings validation refuses malformed addresses and reads invalid stored values as defaults", () => {
  assert.equal(notifySettingProblem("notify.email.to", "me@example.com"), null);
  assert.match(notifySettingProblem("notify.email.to", "me@example.com\r\nBcc: x@y.z"), /email address/);
  assert.match(notifySettingProblem("notify.email.host", "smtp example.com"), /host name/);
  assert.match(notifySettingProblem("notify.email.port", 70_000), /port/);
  assert.equal(notifySettingProblem("notify.imessage.to", "+1 (555) 555-0123"), null);
  assert.match(notifySettingProblem("notify.imessage.to", "not a handle"), /phone number/);
  assert.match(notifySettingProblem("notify.completed.os", "yes"), /true or false/);
  assert.equal(notifySettingProblem("notify.unknown", true), undefined);
  const read = readNotifySettings({ "notify.completed.os": false, "notify.email.to": "bad", "notify.email.port": 587 });
  assert.equal(read["notify.completed.os"], false);
  assert.equal(read["notify.email.to"], null);
  assert.equal(read["notify.email.port"], 587);
  assert.equal(read["notify.blocked.os"], true);
});

test("text: KAI-105 words, the agent's own summary, the source, and the task and agent in the title", () => {
  const context = { task_title: "Fix login", agent_label: "Claude" };
  // KAI-127: a notice goes out as the record is raised, so a finished turn is unread: ready for review.
  assert.deepEqual(notificationText(record("waiting_input", { summary: "Idle, ready for the next prompt" }), context),
    { title: "Fix login · Claude", body: "ready for review · hook" });
  // KAI-127: a turn the provider ended on an API error reads error; a block the agent reported reads blocked.
  assert.equal(notificationText(record("blocked", { summary: "Blocked", channel: "claude:hook:StopFailure" }), context).body, "error · hook");
  assert.equal(notificationText(record("blocked", { summary: "Blocked", channel: "ksp:attention.set" }), context).body, "blocked · hook");
  assert.deepEqual(notificationText(record("waiting_input", { reason: "question", summary: "Which database?" }), context),
    { title: "Fix login · Claude", body: "question · Which database? · hook" });
  assert.equal(notificationText(record("waiting_approval", { summary: "Waiting for approval" }), context).body, "needs approval · hook");
  assert.equal(notificationText(record("runtime_fault", { reason: "runtime_lost", summary: "Runtime fault: runtime_lost", source: "coordinator" }), context).body,
    "runtime fault · runtime_lost · coordinator");
  assert.equal(notificationText(record("runtime_fault", { scope: "host", agent_id: null, task_id: null, reason: "host_unresponsive", source: "coordinator" })).title, "Kairos");
});

test("text: a verified completion shows its claimed outcome beside its evidence (rule 4)", () => {
  const completion = { claimed_outcome: "all tests pass", validation_artifacts: [{ path: "a.txt" }, { path: "b.txt" }, { path: "c.txt" }, { path: "d.txt" }] };
  const text = notificationText(record("completed", { summary: "all tests pass" }), { task_title: "Fix login", agent_label: "Codex", completion });
  assert.equal(text.body, "completed · all tests pass · evidence: a.txt, b.txt, c.txt +1 more · hook");
  const mail = emailMessage(record("completed", { summary: "all tests pass" }), { task_title: "Fix login", agent_label: "Codex", completion });
  assert.equal(mail.subject, "Fix login · Codex · completed");
  assert.match(mail.text, /^completed · all tests pass · evidence/);
  assert.match(mail.text, /Raised: 2026-12-02T21:00:00.000Z/);
  assert.equal(imessageText(record("blocked", { summary: "disk full" }), { task_title: "T" }), "T\nblocked · disk full · hook");
});

test("context: the agent's own title, else its CLI; a lone agent's repeated task title says the CLI", () => {
  const task = { title: "Fix login", agents: [
    { agent_id: "a1", title: "Fix login", provider: "claude", cli: "claude" },
    { agent_id: "a2", title: "Write tests", provider: "codex" },
    { agent_id: "a3", title: null, provider: "generic" },
  ] };
  assert.equal(notifyContextFrom(task, "a1").agent_label, "Claude");
  assert.equal(notifyContextFrom(task, "a2").agent_label, "Write tests");
  assert.equal(notifyContextFrom(task, "a3").agent_label, "Command");
  assert.equal(notifyContextFrom(null, null).agent_label, null);
  const withEvidence = notifyContextFrom(task, "a1", { claimed_outcome: "done", validation_artifacts: [{ path: "x" }, { ok: false }] });
  assert.deepEqual(withEvidence.completion, { claimed_outcome: "done", validation_artifacts: [{ path: "x" }] });
});

test("M20-C14: the notification text takes every separator from joinDisplayParts, never a local template", () => {
  const source = readFileSync(new URL("../src/notifications.ts", import.meta.url), "utf8");
  assert.ok(!source.includes('" · "') && !source.includes("` · `") && !source.includes("·"), "no hand-written middle-dot separator");
  assert.match(source, /joinDisplayParts\(/);
});

test("FloodGate: a 10-item flood delivers 3 at once and the other 7 in one fold, each item exactly once", () => {
  let now = 0;
  let pending = null;
  const single = [];
  const folds = [];
  const gate = new FloodGate({ now: () => now, schedule: (run, ms) => { pending = { run, at: now + ms }; return () => { pending = null; }; },
    deliver: (item) => single.push(item), deliverMany: (items) => folds.push(items) });
  const verdicts = Array.from({ length: 10 }, (_, i) => gate.offer(i));
  assert.deepEqual(verdicts, ["sent", "sent", "sent", ...Array(7).fill("held")]);
  assert.equal(pending.at, 10_000);
  now = pending.at;
  pending.run();
  assert.deepEqual(single, [0, 1, 2]);
  assert.deepEqual(folds, [[3, 4, 5, 6, 7, 8, 9]]);
  // The next window starts fresh: the fold counts as one delivery, so two more go at once.
  now += 1;
  assert.deepEqual([gate.offer(10), gate.offer(11), gate.offer(12)], ["sent", "sent", "held"]);
  gate.flush();
  assert.deepEqual(single.slice(3), [10, 11, 12], "a single held item is delivered alone, not as a fold");
  const all = [...single, ...folds.flat()].sort((a, b) => a - b);
  assert.deepEqual(all, Array.from({ length: 13 }, (_, i) => i));
});

test("floodText counts by state word", () => {
  const text = floodText([record("blocked"), record("blocked"), record("completed"), record("waiting_input", { reason: "question" })]);
  assert.deepEqual(text, { title: "Kairos · 4 agents need you", body: "2 blocked · 1 completed · 1 question" });
});

test("the channel list is os, email, imessage in that order", () => {
  assert.deepEqual([...NOTIFY_CHANNELS], ["os", "email", "imessage"]);
});
