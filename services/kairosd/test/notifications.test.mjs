// KAI-118, M20 device delivery (master plan F2, outline 3.10) over real M5 storage.
//   One record, one notification per channel: the claim is durable across a coordinator restart,
//   a reconnect replay, duplicate events, two apps racing, and a debounce reopen.
//   Walk-away matrix: every event class x channel cell sends exactly when its toggle is on.
//   Nothing leaves the machine until configured (M20-C10 carried into Phase 3).
//   Floods coalesce; the projection rebuild ignores delivery receipts (M20-C8 unchanged).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { evaluateCompletion, NOTIFY_CLASSES, NOTIFY_DEFAULTS, notifyKey, rebuildAttention } from "@kairos/domain";
import { RECORD_NOTIFY_CLASSES } from "@kairos/domain/notifications";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const { EVENT_QUERY_MODULE } = await import(new URL("../dist/ksp/events.js", import.meta.url).href);
const { HandlerRegistry, KspFailure } = await import(new URL("../dist/ksp/handlers.js", import.meta.url).href);
const { NotificationDispatcher, registerNotifications, sendEscalations } = await import(new URL("../dist/notifications/index.js", import.meta.url).href);
const { orchestratorHolds } = await import("@kairos/domain/qchat");

let store;
let task;
const work = mkdtempSync(join(tmpdir(), "kairos-notify-ws-"));
writeFileSync(join(work, "result.txt"), "tests passed\n");

before(async () => {
  store = await openIdentityStore({ modules: [EVENT_QUERY_MODULE] });
  ({ task } = await seed(store));
});
after(async () => {
  await store?.close();
  rmSync(work, { recursive: true, force: true });
});

async function restart() {
  const dir = store.dir;
  await store.close({ keep: true });
  store = await openIdentityStore({ modules: [EVENT_QUERY_MODULE], supportDir: dir });
}
async function running() {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  return s;
}
const status = (s, to, extra = {}) => trigger(store, s, { kind: "status", to, source: "hook" }, extra);
/** Hook activity: the agent is working again, which leaves a waiting state. */
const resume = (s) => trigger(store, s, { kind: "activity", source: "hook" });
const openRecord = async (agentId, kind) => (await store.all("SELECT * FROM attention WHERE agent_id = ? AND kind = ? ORDER BY raised_at DESC LIMIT 1", agentId, kind))[0];
const claim = (attention_id, channel = "os") => store.apply("notification.claim", { attention_id, channel });
const report = (attention_id, channel, outcome) => store.apply("notification.report", { attention_id, channel, outcome });
async function complete(s) {
  const reportBody = { claimed_outcome: "all tests pass", validation_artifacts: [{ path: "result.txt" }], remaining_risks: [] };
  const evaluation = evaluateCompletion(reportBody, { workspace: work, task: null });
  return store.run("agent.report_completion", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, ...reportBody, evaluation });
}
/** A UUIDv7 minted now, which receipted() accepts as fresh. */
const uuidv7 = (n) => { const ms = Date.now().toString(16).padStart(12, "0"); return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7000-8000-${String(n).padStart(12, "0")}`; };
const dispatched = async (attentionId) => store.all("SELECT * FROM events WHERE aggregate_id = ? AND type = 'notification.dispatched' ORDER BY seq", attentionId);

test("one record, one claim per channel: repeats, a restart, and a second channel", async () => {
  const s = await running();
  await status(s, "waiting_approval");
  const record = await openRecord(s.agent_id, "waiting_approval");
  assert.equal((await claim(record.id)).claimed, true);
  for (let i = 0; i < 5; i += 1) assert.equal((await claim(record.id)).claimed, false, "a repeated claim never wins");
  await restart();
  const again = await claim(record.id);
  assert.equal(again.claimed, false, "the receipt survives a coordinator restart");
  assert.equal(again.why, "already_dispatched");
  assert.equal((await claim(record.id, "email")).claimed, true, "each channel has its own claim");
  assert.equal((await dispatched(record.id)).length, 2);
});

test("two apps racing on one daemon: 20 concurrent claims, exactly one wins", async () => {
  const s = await running();
  await status(s, "blocked");
  const record = await openRecord(s.agent_id, "blocked");
  const results = await Promise.all(Array.from({ length: 20 }, () => claim(record.id)));
  assert.equal(results.filter((r) => r.claimed).length, 1);
  assert.equal((await dispatched(record.id)).length, 1);
});

test("duplicate hooks and a debounce reopen keep one record, so one notification", async () => {
  const s = await running();
  for (let i = 0; i < 3; i += 1) await status(s, "waiting_input", { wait_reason: "question" });
  const record = await openRecord(s.agent_id, "waiting_input");
  assert.equal((await claim(record.id)).claimed, true);
  await resume(s);
  await status(s, "waiting_input", { wait_reason: "question" }); // within 10 s: the same record reopens
  const reopened = await openRecord(s.agent_id, "waiting_input");
  assert.equal(reopened.id, record.id);
  assert.equal((await claim(reopened.id)).claimed, false);
});

test("a wait that already cleared is not claimed; a resolved completion still is", async () => {
  const s = await running();
  await status(s, "waiting_approval");
  const wait = await openRecord(s.agent_id, "waiting_approval");
  await resume(s);
  const cleared = await claim(wait.id);
  assert.deepEqual([cleared.claimed, cleared.why, cleared.dispatched_at], [false, "cleared", null]);
  assert.equal((await dispatched(wait.id)).length, 0);

  const done = await complete(s);
  assert.equal(done.verified, true);
  await status(s, "waiting_input", { wait_reason: "turn_end" }); // the turn ends: the completed record clears
  const completed = await store.all("SELECT * FROM attention WHERE id = ?", done.attention_id);
  assert.notEqual(completed[0].resolved_at, null);
  assert.equal((await claim(done.attention_id)).claimed, true, "a finished turn must not swallow the completion notice");
});

test("receipts: one outcome per claim; a report without a claim is refused; no attention row changes", async () => {
  const s = await running();
  await status(s, "blocked");
  const record = await openRecord(s.agent_id, "blocked");
  await assert.rejects(report(record.id, "os", "shown"), (e) => e.code === "E_INVALID_ARGUMENT");
  await claim(record.id);
  assert.equal((await report(record.id, "os", "shown")).recorded, true);
  assert.equal((await report(record.id, "os", "failed")).recorded, false);
  await assert.rejects(claim(record.id, "sms"), (e) => e.code === "E_INVALID_ARGUMENT");
  await assert.rejects(store.apply("notification.claim", { attention_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194", channel: "os" }), (e) => e.code === "E_NOT_FOUND");
  // M20-C8: replaying every attention-aggregate event, receipts included, rebuilds the table.
  const events = (await store.all("SELECT seq, type, payload_json FROM events WHERE aggregate_type = 'attention' ORDER BY seq"))
    .map((e) => ({ seq: e.seq, type: e.type, payload: JSON.parse(e.payload_json) }));
  assert.ok(events.some((e) => e.type === "notification.delivered"));
  const rebuilt = rebuildAttention(events);
  for (const row of await store.all("SELECT * FROM attention")) assert.deepEqual({ ...rebuilt.get(row.id) }, { ...row });
});

test("KSP notification.claim: receipted for desktop and cli, refused for hook, replay answers the same", async () => {
  const s = await running();
  await status(s, "blocked");
  const record = await openRecord(s.agent_id, "blocked");
  const registry = new HandlerRegistry();
  // receipt.get lives in the launch module, which this store does not load; read the table directly.
  const storage = {
    command: (...args) => store.storage.command(...args),
    query: async (name, params) => name === "receipt.get"
      ? (await store.all("SELECT * FROM command_receipts WHERE command_id = ?", params.command_id))[0] ?? null
      : store.storage.query(name, params),
  };
  registerNotifications(registry, async () => ({ storage, codes: STORAGE_CODES }));
  const { handler } = registry.get("notification.claim");
  const as = (role) => ({ connectionId: 1, socket: null, role, capabilities: new Set(), binding: null, readonly: false });
  const id = uuidv7(1);
  await assert.rejects(handler(as("hook"), { command_id: id, attention_id: record.id, channel: "os" }), (e) => e instanceof KspFailure && e.error.code === "E_ROLE_FORBIDDEN");
  const first = await handler(as("desktop"), { command_id: id, attention_id: record.id, channel: "os" });
  assert.equal(first.claimed, true);
  assert.equal(first.receipt.replayed, false);
  const replay = await handler(as("desktop"), { command_id: id, attention_id: record.id, channel: "os" });
  assert.equal(replay.claimed, true, "a retried command replays its receipt, so a lost answer still shows once");
  assert.equal(replay.receipt.replayed, true);
  const other = await handler(as("cli"), { command_id: uuidv7(2), attention_id: record.id, channel: "os" });
  assert.equal(other.claimed, false);
  assert.equal((await dispatched(record.id)).length, 1);
});

// --- The dispatcher: email and iMessage from kairosd -------------------------------------------

function recorder() {
  const sent = { email: [], imessage: [] };
  return { sent, channels: {
    email: { async send(_settings, message) { sent.email.push(message); } },
    imessage: { async send(_settings, message) { sent.imessage.push(message); } },
  } };
}
const configured = (toggles = {}) => ({
  ...NOTIFY_DEFAULTS,
  "notify.email.to": "me@example.com",
  "notify.email.host": "smtp.example.com",
  "notify.imessage.to": "+15555550123",
  ...toggles,
});
function dispatcher(settings, channels, extra = {}) {
  // catchUpMs 0: a test sees only its own raises, never an earlier test's.
  return new NotificationDispatcher({ storage: store.storage, settings: () => settings, channels, trace: () => {}, pollMs: 60_000, catchUpMs: 0, ...extra });
}

test("M20-C10 carried: with default settings nothing leaves the machine", async () => {
  const { sent, channels } = recorder();
  const d = dispatcher({ ...NOTIFY_DEFAULTS }, channels);
  await d.start();
  const s = await running();
  await status(s, "blocked");
  await complete(s);
  await d.poll();
  await d.stop();
  assert.deepEqual([sent.email.length, sent.imessage.length], [0, 0]);
});

test("KAI-154: while the QChat Orchestrator watches with Quiet on, the records it handles are held and permission dialogs still notify", async () => {
  const { sent, channels } = recorder();
  const d = dispatcher(configured({ "notify.idle.email": true, "notify.blocked.email": true }), channels, { held: (record) => orchestratorHolds(record, { watch: true, quiet: true }) });
  await d.start();
  const idle = await running();
  await status(idle, "waiting_input", { wait_reason: "turn_end" });
  const blocked = await running();
  await status(blocked, "waiting_approval");
  await d.poll();
  await d.stop();
  assert.equal(sent.email.length, 1, "only the permission dialog's notice leaves");
  assert.ok(d.stats.skipped >= 1, "the turn end is held for the Orchestrator");
});

test("KAI-154: the Orchestrator's escalations go out on the channels its row enables, and nowhere by default", async () => {
  const support = mkdtempSync(join(tmpdir(), "kairos-notify-esc-"));
  try {
    const escalation = { escalation_id: "esc-1", task_key: "KAI-12", agent_id: null, reason: "decision", text: "Pick the storage engine.", at: "2026-12-06T12:00:00.000Z", attention_id: null, source: "orchestrator" };
    const quiet = recorder();
    await sendEscalations(support, [escalation], () => {}, quiet.channels);
    assert.deepEqual(quiet.sent, { email: [], imessage: [] }, "no settings file: nothing leaves the machine");
    writeFileSync(join(support, "settings.json"), JSON.stringify({ "notify.orchestrator.email": true, "notify.email.to": "me@example.com", "notify.email.host": "smtp.example.com", "notify.imessage.to": "+15555550123" }));
    const { sent, channels } = recorder();
    await sendEscalations(support, [escalation], () => {}, channels);
    assert.equal(sent.email.length, 1);
    assert.equal(sent.imessage.length, 0, "iMessage stays off until its toggle is on");
    assert.equal(sent.email[0].subject, "Orchestrator needs you · KAI-12");
    assert.match(sent.email[0].text, /^Decision: Pick the storage engine\./);
    const many = recorder();
    await sendEscalations(support, [escalation, { ...escalation, escalation_id: "esc-2", task_key: "KAI-13" }], () => {}, many.channels);
    assert.equal(many.sent.email[0].subject, "Orchestrator needs you on 2 items");
  } finally {
    rmSync(support, { recursive: true, force: true });
  }
});

test("walk-away matrix: each class x channel cell sends exactly when its toggle is on", async () => {
  // One record per class: completed, blocked (needs approval), idle (turn end), requested (attention.set other).
  const cases = {
    completed: async (s) => (await complete(s)).attention_id,
    blocked: async (s) => { await status(s, "waiting_approval"); return (await openRecord(s.agent_id, "waiting_approval")).id; },
    idle: async (s) => { await status(s, "waiting_input", { wait_reason: "turn_end" }); return (await openRecord(s.agent_id, "waiting_input")).id; },
    requested: async (s) => (await store.run("attention.raise", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, reason: "other", summary: "look at the plan" })).attention_id,
    // KAI-156: `kairos notify` from the agent's shell.
    notice: async (s) => (await store.run("attention.notify", { task_id: task.task_id, title: "Report ready", body: "All green", file: null, agent_id: s.agent_id, session_id: s.session_id })).attention_id,
  };
  // KAI-154: the orchestrator class is the QChat Orchestrator's escalations, not an attention record.
  for (const cls of RECORD_NOTIFY_CLASSES) {
    for (const channel of ["email", "imessage"]) {
      const toggles = Object.fromEntries(NOTIFY_CLASSES.flatMap((c) => ["os", "email", "imessage"].map((ch) => [notifyKey(c, ch), c === cls && ch === channel])));
      const { sent, channels } = recorder();
      const d = dispatcher(configured(toggles), channels);
      await d.start();
      const fired = [];
      for (const other of RECORD_NOTIFY_CLASSES) {
        const s = await running();
        fired.push([other, await cases[other](s)]);
      }
      await d.poll();
      await d.stop();
      assert.equal(sent[channel].length, 1, `${cls} x ${channel}: exactly one send`);
      assert.equal(sent[channel === "email" ? "imessage" : "email"].length, 0, `${cls} x ${channel}: the other channel stays quiet`);
      const [, id] = fired.find(([c]) => c === cls);
      assert.equal((await dispatched(id)).filter((e) => JSON.parse(e.payload_json).channel === channel).length, 1);
      const delivered = await store.all("SELECT payload_json FROM events WHERE aggregate_id = ? AND type = 'notification.delivered'", id);
      assert.equal(JSON.parse(delivered[0].payload_json).outcome, "sent");
    }
  }
});

test("a dispatcher restart (catch-up) resends nothing already sent, and sends what a crash left", async () => {
  const t0 = Date.now();
  const { sent, channels } = recorder();
  const settings = configured({ [notifyKey("blocked", "email")]: true });
  const d1 = dispatcher(settings, channels);
  await d1.start();
  const s1 = await running();
  await status(s1, "blocked");
  await d1.poll();
  await d1.stop();
  assert.equal(sent.email.length, 1);
  // A raise committed while no dispatcher ran (a crash between commit and dispatch).
  const s2 = await running();
  await status(s2, "blocked");
  const d2 = dispatcher(settings, channels, { catchUpMs: Date.now() - t0 + 1 }); // this test's raises only
  await d2.start();
  await d2.poll();
  await d2.poll();
  await d2.stop();
  assert.equal(sent.email.length, 2, "the restart sent the missed raise once and the first one never again");
});

test("floods coalesce: 10 raises in one window send 3 at once and fold the other 7 into one", async () => {
  const { sent, channels } = recorder();
  let clock = Date.now();
  const timers = [];
  const d = dispatcher(configured({ [notifyKey("blocked", "imessage")]: true }), channels, {
    now: () => clock,
    schedule: (run) => { timers.push(run); return () => {}; },
  });
  await d.start();
  for (let i = 0; i < 10; i += 1) await status(await running(), "blocked");
  await d.poll();
  for (let i = 0; i < 200 && sent.imessage.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.imessage.length, 3);
  clock += 10_000;
  for (const run of timers.splice(0)) run();
  await d.stop();
  assert.equal(sent.imessage.length, 4);
  assert.match(sent.imessage[3].text, /7 agents need you/);
  assert.match(sent.imessage[3].text, /7 blocked/);
});

test("a failed send is a failed receipt, never a retry storm or a second claim", async () => {
  const failing = { async send() { throw new Error("SMTP AUTH refused: 535 bad credentials"); } };
  const d = dispatcher(configured({ [notifyKey("blocked", "email")]: true }), { email: failing, imessage: failing });
  await d.start();
  const s = await running();
  await status(s, "blocked");
  const record = await openRecord(s.agent_id, "blocked");
  await d.poll();
  await d.poll();
  await d.stop();
  const delivered = await store.all("SELECT payload_json FROM events WHERE aggregate_id = ? AND type = 'notification.delivered'", record.id);
  assert.equal(delivered.length, 1);
  assert.deepEqual(JSON.parse(delivered[0].payload_json).outcome, "failed");
  assert.equal(d.stats.failed, 1);
});
