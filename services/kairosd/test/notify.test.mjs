// KAI-156 `kairos notify` in kairosd over real M5 storage: the attention.notify domain handler
// (agent- and task-scoped notices, one record per notice, refusals), the KSP handler with its
// file copy (hook binding, roles, replay), M20 device delivery through the notify settings with
// fake channels (the notice class and its own text), the projection rebuild (M20-C8), a resume
// that leaves the notice open, and the QChat watcher ignoring notices.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { NOTIFY_DEFAULTS, notifyKey, rebuildAttention } from "@kairos/domain";
import { channelsFor, emailMessage, imessageText, notificationText, notifyClassOf } from "@kairos/domain/notifications";
import { watchReason } from "@kairos/domain/qchat";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const { EVENT_QUERY_MODULE } = await import(new URL("../dist/ksp/events.js", import.meta.url).href);
const { HandlerRegistry, KspFailure } = await import(new URL("../dist/ksp/handlers.js", import.meta.url).href);
const { registerAttention, storageAttentionSource } = await import(new URL("../dist/ksp/attention.js", import.meta.url).href);
const { NotificationDispatcher } = await import(new URL("../dist/notifications/index.js", import.meta.url).href);
const { sweepExpiredNotices } = await import(new URL("../../../packages/domain/dist/attention/handlers.js", import.meta.url).href);

let store;
let task;
let other;
const support = mkdtempSync(join(tmpdir(), "kairos-notice-support-"));

before(async () => {
  store = await openIdentityStore({ modules: [EVENT_QUERY_MODULE] });
  const { tasks } = await seed(store, { tasks: 2 });
  [task, other] = await Promise.all(tasks.map((t) => store.query("task.get", { task_id: t.task_id })));
});
after(async () => {
  await store?.close();
  rmSync(support, { recursive: true, force: true });
});

const sha = (text) => createHash("sha256").update(text).digest("hex");
const uuidv7 = (n) => { const ms = Date.now().toString(16).padStart(12, "0"); return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7000-8000-${String(n).padStart(12, "0")}`; };
let n = 100;
async function running(on = task) {
  const s = await store.run("session.create", { task_id: on.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  return s;
}
const notify = (args) => store.run("attention.notify", { task_id: task.task_id, title: "Report ready", body: "All green", file: null, ...args });
const row = async (id) => (await store.all("SELECT * FROM attention WHERE id = ?", id))[0];

function ksp() {
  const registry = new HandlerRegistry();
  // receipt.get lives in the launch module, which this store does not load; read the table directly.
  const storage = {
    command: (...args) => store.storage.command(...args),
    query: async (name, params) => name === "receipt.get"
      ? (await store.all("SELECT * FROM command_receipts WHERE command_id = ?", params.command_id))[0] ?? null
      : store.storage.query(name, params),
  };
  registerAttention(registry, async () => storageAttentionSource(storage, STORAGE_CODES, support));
  const as = (role, binding = null) => ({ connectionId: 1, socket: null, role, capabilities: new Set(), binding, readonly: false });
  return { call: (type, request, body) => registry.get(type).handler(request, body), as };
}

test("a notice outside an agent session is task-scoped; from an agent it names the agent; each notice is its own record", async () => {
  const a = await notify({});
  assert.equal(a.scope, "task");
  assert.equal(a.agent_id, null);
  const r = await row(a.attention_id);
  assert.deepEqual([r.scope, r.kind, r.reason, r.task_id, r.agent_id, r.session_id, r.runtime_id], ["task", "requested", "notify", task.task_id, null, null, null]);
  assert.equal(r.summary, "Report ready: All green");
  assert.deepEqual(JSON.parse(r.notice_json), { title: "Report ready", body: "All green", file: null });

  const s = await running();
  const b = await notify({ agent_id: s.agent_id, session_id: s.session_id });
  const c = await notify({ agent_id: s.agent_id, session_id: s.session_id, title: "Second" });
  assert.notEqual(b.attention_id, c.attention_id, "a second notice from one agent is a new record, so it notifies again");
  const rb = await row(b.attention_id);
  assert.deepEqual([rb.scope, rb.agent_id, rb.session_id, rb.runtime_id, rb.source], ["agent", s.agent_id, s.session_id, null, "hook"]);
  const raised = await store.all("SELECT count(*) AS n FROM events WHERE type = 'attention.raised' AND aggregate_id IN (?, ?)", b.attention_id, c.attention_id);
  assert.equal(raised[0].n, 2);

  // task.get lists the task-scoped notice; the agent's own come through its snapshot in kairosd.
  const view = await store.query("task.get", { task_id: task.task_id });
  assert.ok(view.attention.some((x) => x.attention_id === a.attention_id && x.notice.title === "Report ready"));
  assert.ok(!view.attention.some((x) => x.attention_id === b.attention_id));
});

test("refusals: an agent on another task, an empty title, an over-long body, a bad file record, an unknown task", async () => {
  const s = await running(other);
  await assert.rejects(notify({ agent_id: s.agent_id }), /own task/);
  await assert.rejects(notify({ title: "   " }), /title must not be empty/);
  await assert.rejects(notify({ body: "x".repeat(4001) }), /body must be a string of at most 4000/);
  await assert.rejects(notify({ file: { name: "a.txt", path: "notices/x/a.txt", bytes: 1, sha256: "0".repeat(64), source_path: "/a.txt" } }), /\.md file name/);
  await assert.rejects(notify({ file: { name: "a.md", path: "../a.md", bytes: 1, sha256: "0".repeat(64), source_path: "/a.md" } }), /notices\/<command_id>/);
  await assert.rejects(notify({ task_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708100" }), /no task/);
});

test("KSP attention.notify: stores the file under the task folder, binds a hook to its own task and agent, replays once", async () => {
  const { call, as } = ksp();
  const text = "# Report\n\n**BLUF:** fine.\n";
  const id = uuidv7(n++);
  const body = { command_id: id, task_id: task.task_id, title: "ECC PR bot", body: "3 merged", file: { name: "REPORT.md", source_path: "/Users/x/REPORT.md", text } };
  const first = await call("attention.notify", as("cli"), body);
  assert.equal(first.receipt.replayed, false);
  assert.deepEqual(first.notice.file, { name: "REPORT.md", path: `notices/${id}/REPORT.md`, bytes: Buffer.byteLength(text), sha256: sha(text), source_path: "/Users/x/REPORT.md" });
  assert.equal(readFileSync(join(support, "tasks", task.key, "notices", id, "REPORT.md"), "utf8"), text);
  const again = await call("attention.notify", as("cli"), body);
  assert.equal(again.receipt.replayed, true);
  assert.equal(again.attention_id, first.attention_id);
  assert.equal((await store.all("SELECT count(*) AS n FROM attention WHERE id = ?", first.attention_id))[0].n, 1);
  await assert.rejects(call("attention.notify", as("cli"), { ...body, title: "changed" }), (e) => e instanceof KspFailure && e.error.code === "E_IDEMPOTENCY_CONFLICT");

  const file = await call("attention.notice_file", as("desktop"), { attention_id: first.attention_id });
  assert.deepEqual([file.text, file.missing], [text, false]);

  const s = await running();
  const binding = { kind: "report", task_id: task.task_id, agent_id: s.agent_id, session_id: s.session_id, runtime_epoch: 1 };
  const mine = await call("attention.notify", as("hook", binding), { command_id: uuidv7(n++), task_id: task.task_id, title: "Mine", body: "" });
  assert.deepEqual([mine.scope, mine.agent_id], ["agent", s.agent_id]);
  // A body agent_id is never trusted: only the binding names the agent.
  const spoof = await call("attention.notify", as("cli"), { command_id: uuidv7(n++), task_id: task.task_id, title: "Spoof", body: "", agent_id: s.agent_id });
  assert.deepEqual([spoof.scope, spoof.agent_id], ["task", null]);
  const otherId = uuidv7(n++);
  await assert.rejects(call("attention.notify", as("hook", binding), { command_id: otherId, task_id: other.task_id, title: "x", body: "" }), (e) => e instanceof KspFailure && e.error.code === "E_ROLE_FORBIDDEN");
  await assert.rejects(call("attention.notify", as("hook", null), { command_id: uuidv7(n++), task_id: task.task_id, title: "x", body: "" }), (e) => e instanceof KspFailure && e.error.code === "E_RUNTIME_TOKEN");
  await assert.rejects(call("attention.notify", as("remote"), { command_id: uuidv7(n++), task_id: task.task_id, title: "x", body: "" }), (e) => e instanceof KspFailure && e.error.code === "E_ROLE_FORBIDDEN");
  await assert.rejects(call("attention.notify", as("cli"), { ...body, command_id: uuidv7(n++), file: { ...body.file, name: "../x.md" } }), (e) => e instanceof KspFailure && e.error.code === "E_INVALID_ARGUMENT");
  await assert.rejects(call("attention.notify", as("cli"), { ...body, command_id: uuidv7(n++), file: { ...body.file, text: "é".repeat(98_305) } }), (e) => e instanceof KspFailure && /at most 196608/.test(e.error.message));
  assert.equal(existsSync(join(support, "tasks", other.key)), false, "a refused notice stores nothing");
});

test("M20 delivery: a notice routes by the notice class (This Mac on by default) and reads as its sender wrote it", async () => {
  assert.equal(notifyClassOf({ kind: "requested", reason: "notify" }), "notice");
  assert.equal(notifyClassOf({ kind: "requested", reason: "other" }), "requested");
  assert.deepEqual(channelsFor({ kind: "requested", reason: "notify" }, NOTIFY_DEFAULTS), ["os"], "the maintainer's defaults show a banner");
  assert.deepEqual(channelsFor({ kind: "requested", reason: "other" }, NOTIFY_DEFAULTS), []);

  const sent = { email: [], imessage: [] };
  const channels = { email: { async send(_s, m) { sent.email.push(m); } }, imessage: { async send(_s, m) { sent.imessage.push(m); } } };
  const settings = { ...NOTIFY_DEFAULTS, "notify.email.to": "me@example.com", "notify.email.host": "smtp.example.com", "notify.imessage.to": "+15555550123",
    [notifyKey("notice", "email")]: true, [notifyKey("notice", "imessage")]: true };
  const d = new NotificationDispatcher({ storage: store.storage, settings: () => settings, channels, trace: () => {}, pollMs: 60_000, catchUpMs: 0 });
  await d.start();
  const file = { name: "REPORT.md", path: `notices/${uuidv7(n++)}/REPORT.md`, bytes: 3, sha256: sha("abc"), source_path: "/tmp/REPORT.md" };
  const r = await notify({ title: "ECC PR bot 2026-12-07", body: "3 merged, 1 held.", file });
  // An ordinary attention request with notice toggles only stays quiet: the classes are separate rows.
  const s = await running();
  await store.run("attention.raise", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, reason: "other", summary: "look" });
  await d.poll();
  await d.stop();
  assert.equal(sent.email.length, 1);
  assert.equal(sent.imessage.length, 1);
  assert.equal(sent.email[0].subject, "ECC PR bot 2026-12-07");
  assert.match(sent.email[0].text, /^3 merged, 1 held\.\n\nTask: Task 1\n/);
  assert.match(sent.email[0].text, /Attached: REPORT\.md \(open it from the notice in Kairos\)/);
  assert.equal(sent.imessage[0].text, "ECC PR bot 2026-12-07\n3 merged, 1 held.");
  const delivered = await store.all("SELECT payload_json FROM events WHERE aggregate_id = ? AND type = 'notification.delivered'", r.attention_id);
  assert.equal(delivered.length, 2);

  const record = { attention_id: r.attention_id, scope: "task", agent_id: null, task_id: task.task_id, kind: "requested", reason: "notify", summary: "x", source: "coordinator", raised_at: new Date().toISOString(), notice: { title: "T", body: "", file } };
  assert.deepEqual(notificationText(record, { task_title: "Task 1" }), { title: "T", body: "Attached: REPORT.md" });
  assert.deepEqual(notificationText({ ...record, notice: { title: "T", body: "", file: null } }, { task_title: "Task 1", agent_label: "Codex" }), { title: "T", body: "Task 1 · Codex" });
  assert.equal(emailMessage(record).subject, "T");
  assert.equal(imessageText(record), "T\nAttached: REPORT.md");
});

test("a resume leaves the agent's notice open; acknowledging resolves it; the projection rebuild matches (M20-C8)", async () => {
  const s = await running();
  await store.apply("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: `thread-${randomUUID()}` });
  const r = await notify({ agent_id: s.agent_id, session_id: s.session_id });
  await trigger(store, s, { kind: "host_lost" });
  await store.run("session.resume", { session_id: s.session_id, resume: "supported" });
  assert.equal((await row(r.attention_id)).resolved_at, null, "a new runtime generation does not supersede a notice");
  const snapshot = await store.query("attention.open", { agent_id: s.agent_id });
  assert.ok(snapshot.some((x) => x.attention_id === r.attention_id && x.notice?.title === "Report ready"));
  await store.run("attention.acknowledge", { attention_id: r.attention_id }, { client_role: "desktop" });
  assert.equal((await row(r.attention_id)).resolution, "acknowledged");

  const events = (await store.all("SELECT seq, type, payload_json FROM events WHERE aggregate_type = 'attention' ORDER BY seq"))
    .map((e) => ({ seq: e.seq, type: e.type, payload: JSON.parse(e.payload_json) }));
  const rebuilt = rebuildAttention(events);
  for (const x of await store.all("SELECT * FROM attention")) assert.deepEqual({ ...rebuilt.get(x.id) }, { ...x });
});

test("the QChat orchestrator never handles a notice as a stopped agent", () => {
  assert.equal(watchReason({ kind: "requested", reason: "notify" }), null);
  assert.equal(watchReason({ kind: "requested", reason: "other" }), "requested");
});

test("KAI-231: attention.notice_view marks open task and agent notices viewed and replays cleanly in rebuildAttention", async () => {
  const { call, as } = ksp();
  const s = await running();
  const taskNotice = await call("attention.notify", as("cli"), {
    command_id: uuidv7(n++),
    task_id: task.task_id,
    title: "Task view check",
    body: "Ready for QA.",
    auto_clear_minutes: 180,
    clear_unseen: true,
  });
  assert.equal(taskNotice.notice.auto_clear_minutes, 180);
  assert.equal(taskNotice.notice.clear_unseen, true);

  const binding = { kind: "report", task_id: task.task_id, agent_id: s.agent_id, session_id: s.session_id, runtime_epoch: 1 };
  const agentNotice = await call("attention.notify", as("hook", binding), {
    command_id: uuidv7(n++),
    task_id: task.task_id,
    title: "Agent view check",
    body: "Done.",
  });

  await assert.rejects(call("attention.notice_view", as("hook", binding), { command_id: uuidv7(n++), task_id: task.task_id }), (e) => e instanceof KspFailure && e.error.code === "E_ROLE_FORBIDDEN");
  await assert.rejects(call("attention.notice_view", as("remote"), { command_id: uuidv7(n++), task_id: task.task_id }), (e) => e instanceof KspFailure && e.error.code === "E_ROLE_FORBIDDEN");

  const viewed = await call("attention.notice_view", as("desktop"), { command_id: uuidv7(n++), task_id: task.task_id });
  assert.ok(viewed.updated_count >= 2);
  assert.ok(viewed.attention_ids.includes(taskNotice.attention_id));
  assert.ok(viewed.attention_ids.includes(agentNotice.attention_id));
  assert.equal(JSON.parse((await row(taskNotice.attention_id)).notice_json).viewed_at, viewed.viewed_at);
  assert.equal(JSON.parse((await row(agentNotice.attention_id)).notice_json).viewed_at, viewed.viewed_at);

  // Calling again does not update already-viewed notices.
  const second = await call("attention.notice_view", as("desktop"), { command_id: uuidv7(n++), task_id: task.task_id });
  assert.equal(second.updated_count, 0);

  // Sweep over real storage respects remaining TTL and enabled: false.
  assert.deepEqual(await store.apply("attention.sweep_notices", { enabled: false }, { client_role: "coordinator" }), { cleared: 0, attention_ids: [] });
  assert.deepEqual(await store.apply("attention.sweep_notices", { enabled: true, default_minutes: 4320, require_viewed: true }, { client_role: "coordinator" }), { cleared: 0, attention_ids: [] });

  const events = (await store.all("SELECT seq, type, payload_json FROM events WHERE aggregate_type = 'attention' ORDER BY seq"))
    .map((e) => ({ seq: e.seq, type: e.type, payload: JSON.parse(e.payload_json) }));
  const rebuilt = rebuildAttention(events);
  for (const x of await store.all("SELECT * FROM attention")) assert.deepEqual({ ...rebuilt.get(x.id) }, { ...x });
});

test("KAI-231: sweepExpiredNotices enforces viewed requirement, custom delays, off/never, and enabled toggle", () => {
  const now = Date.parse("2026-12-16T20:00:00.000Z");
  const min = 60_000;
  const rows = [
    // Default 3d, viewed 3d+1m ago -> clear
    { id: "n-viewed-expired", dedupe_key: "k1", scope: "task", kind: "requested", reason: "notify", task_id: "t1", agent_id: null, session_id: null, runtime_id: null, source: "coordinator", summary: "s", completion_id: null, status_event_seq: null, raised_at: now - 5 * 1440 * min, updated_at: now, acknowledged_at: null, resolved_at: null, resolution: null, raise_count: 1, channel: "ksp", notice_json: JSON.stringify({ title: "A", body: "", file: null, viewed_at: new Date(now - 4321 * min).toISOString() }) },
    // Unseen, raised 10d ago, require_viewed default -> keep
    { id: "n-unseen-keep", dedupe_key: "k2", scope: "task", kind: "requested", reason: "notify", task_id: "t1", agent_id: null, session_id: null, runtime_id: null, source: "coordinator", summary: "s", completion_id: null, status_event_seq: null, raised_at: now - 10 * 1440 * min, updated_at: now, acknowledged_at: null, resolved_at: null, resolution: null, raise_count: 1, channel: "ksp", notice_json: JSON.stringify({ title: "B", body: "", file: null }) },
    // Unseen, clear_unseen: true, raised 4d ago -> clear
    { id: "n-clear-unseen", dedupe_key: "k3", scope: "task", kind: "requested", reason: "notify", task_id: "t1", agent_id: null, session_id: null, runtime_id: null, source: "coordinator", summary: "s", completion_id: null, status_event_seq: null, raised_at: now - 4 * 1440 * min, updated_at: now, acknowledged_at: null, resolved_at: null, resolution: null, raise_count: 1, channel: "ksp", notice_json: JSON.stringify({ title: "C", body: "", file: null, clear_unseen: true }) },
    // auto_clear_minutes: null -> never clear even if viewed 20d ago
    { id: "n-never", dedupe_key: "k4", scope: "task", kind: "requested", reason: "notify", task_id: "t1", agent_id: null, session_id: null, runtime_id: null, source: "coordinator", summary: "s", completion_id: null, status_event_seq: null, raised_at: now - 20 * 1440 * min, updated_at: now, acknowledged_at: null, resolved_at: null, resolution: null, raise_count: 1, channel: "ksp", notice_json: JSON.stringify({ title: "D", body: "", file: null, auto_clear_minutes: null, viewed_at: new Date(now - 20 * 1440 * min).toISOString() }) },
    // Custom auto_clear_minutes: 60, viewed 61m ago -> clear even when default is 3d
    { id: "n-custom", dedupe_key: "k5", scope: "task", kind: "requested", reason: "notify", task_id: "t1", agent_id: null, session_id: null, runtime_id: null, source: "coordinator", summary: "s", completion_id: null, status_event_seq: null, raised_at: now - 120 * min, updated_at: now, acknowledged_at: null, resolved_at: null, resolution: null, raise_count: 1, channel: "ksp", notice_json: JSON.stringify({ title: "E", body: "", file: null, auto_clear_minutes: 60, viewed_at: new Date(now - 61 * min).toISOString() }) },
  ];
  const makeTx = () => {
    const resolved = new Map();
    const tx = {
      now: () => now,
      all: () => rows.filter((r) => !resolved.has(r.id)),
      run: (_sql, ...params) => {
        // resolveAttention executes: UPDATE attention SET resolved_at = ?, resolution = ?, updated_at = ? WHERE id = ? AND resolved_at IS NULL
        if (params.length === 4 && params[1] === "cleared") resolved.set(params[3], params[1]);
      },
      appendEvent: () => 1,
    };
    return { tx, resolved };
  };

  assert.deepEqual(sweepExpiredNotices(makeTx().tx, { enabled: false, default_minutes: 4320, require_viewed: true }), { cleared: 0, attention_ids: [] });

  const first = makeTx();
  const res1 = sweepExpiredNotices(first.tx, { enabled: true, default_minutes: 4320, require_viewed: true });
  assert.deepEqual(res1.attention_ids, ["n-viewed-expired", "n-clear-unseen", "n-custom"]);
  assert.equal(first.resolved.get("n-never"), undefined);
  assert.equal(first.resolved.get("n-unseen-keep"), undefined);

  const second = makeTx();
  const res2 = sweepExpiredNotices(second.tx, { enabled: true, default_minutes: 4320, require_viewed: false });
  assert.deepEqual(res2.attention_ids, ["n-viewed-expired", "n-unseen-keep", "n-clear-unseen", "n-custom"]);
  assert.equal(second.resolved.get("n-never"), undefined);
});
