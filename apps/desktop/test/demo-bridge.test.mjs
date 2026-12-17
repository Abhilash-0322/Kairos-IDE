// KAI-091 lane 7: the demo bridge (test/live/demo) stands in for kairosd so
// renderer lanes can see their UI. These tests drive it through the app's own
// ListModel, ControlConnection, TerminalViews, and TerminalStream, so the
// load contract, revisions, events, files, and the terminal port protocol are
// checked against the real consumers. No browser and no daemon.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { ControlConnection } from "../dist/renderer/bridge/control.js";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { TerminalViews } from "../dist/renderer/bridge/terminal.js";
import { ListModel } from "../dist/renderer/load.js";
import { TerminalStream } from "../dist/renderer/terminal-stream.js";
import { uuidv7 } from "../dist/renderer/uuid.js";
import { createDemoBridge } from "./live/demo/demo-bridge.mjs";
import { createFixtures } from "./live/demo/demo-fixtures.mjs";
import { kspBrowserRegistry } from "@kairos/ksp/browser/schemas";

const NOW = Date.parse("2026-11-26T19:00:00.000Z");

/** A demo bridge with no artificial delays, plus a loaded ListModel wired as App wires it. */
function demo(t, options = {}) {
  const warnings = [];
  const made = createDemoBridge({ ControlConnection, TerminalViews, allowlist: CALLABLE_TYPES, registry: kspBrowserRegistry(),
    warn: (message) => warnings.push(message), transitionMs: 0, streamMs: 0, ...options });
  // Every response for a type the checked-in KSP schema knows must pass it, so
  // the demo cannot drift from the wire shapes once the new types are merged.
  t.after(() => { made.dispose(); assert.deepEqual(warnings.filter((message) => message.includes("response schema")), []); });
  const events = [];
  made.bridge.ksp.onEvent((msg) => events.push(msg));
  return { ...made, events, warnings, call: (type, body) => made.bridge.ksp.call(type, body) };
}

async function loaded(t, options) {
  const made = demo(t, options);
  const model = new ListModel(made.bridge);
  made.bridge.ksp.onEvent((msg) => model.handleMessage(msg));
  t.after(() => model.dispose());
  await model.load();
  assert.equal(model.current.phase, "ready", model.current.error ?? "");
  return { ...made, model };
}

async function until(condition, what = "condition") {
  const end = Date.now() + 4_000;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const failure = (code) => (error) => {
  assert.equal(error.code, code, error.message);
  return true;
};
const kspEvents = (events, type) => events.filter((msg) => msg.kind === "event" && msg.event.body.type === type).map((msg) => msg.event.body);

test("the daemon is ready, and a failed start recovers on ensureStarted", async (t) => {
  const { bridge } = demo(t);
  assert.equal((await bridge.daemon.status()).state, "ready");
  const down = demo(t, { daemonState: "failed" }).bridge;
  const status = await down.daemon.status();
  assert.equal(status.state, "failed");
  assert.ok(status.remediation);
  assert.equal((await down.daemon.ensureStarted()).state, "ready");
});

test("subscribe then snapshot: ListModel loads two projects, ordered open tasks, agents, and closed tasks", async (t) => {
  const { model, daemon, call } = await loaded(t);
  const state = model.current;
  assert.equal(state.subscriptionActive, true);
  assert.equal(state.stale, false);
  assert.equal(state.projects.length, 2);
  assert.equal(state.selectedProjectId, daemon.ids.projects.kairos);
  assert.ok(state.tasks.length >= 4);
  assert.deepEqual(state.tasks.map((task) => task.order_key), state.tasks.map((task) => task.order_key).toSorted());
  for (const task of state.tasks) {
    assert.match(task.summary, /What:[\s\S]*Why:[\s\S]*How:/);
    assert.ok(["critical", "high", "medium", "low"].includes(task.priority));
    assert.equal(typeof task.pinned, "boolean");
    assert.ok(task.created_at && task.updated_at && task.key);
  }
  const states = state.tasks.flatMap((task) => task.agents.map((agent) => agent.status.state));
  for (const wanted of ["running", "waiting_input", "blocked", "completed", "waiting_approval"]) assert.ok(states.includes(wanted), `an agent in ${wanted}`);
  await model.expandClosed();
  assert.ok(model.current.closedTasks.some((task) => task.status === "resolved"));
  const second = await call("task.list", { project_id: daemon.ids.projects.focusQueue, cursor: null, limit: 100 });
  assert.equal(model.current.tasks.length + model.current.closedTasks.length + second.tasks.length, 6, "six fixture tasks");
  assert.equal(second.tasks[0].agents, undefined, "task.list carries no agents, as kairosd's wire view does");
});

test("task.list pages with a cursor", async (t) => {
  const { call, daemon } = demo(t);
  const first = await call("task.list", { project_id: daemon.ids.projects.kairos, cursor: null, limit: 2 });
  assert.equal(first.tasks.length, 2);
  assert.ok(first.next_cursor);
  const rest = await call("task.list", { project_id: daemon.ids.projects.kairos, cursor: first.next_cursor, limit: 100 });
  assert.equal(rest.next_cursor, null);
  assert.equal(new Set([...first.tasks, ...rest.tasks].map((task) => task.task_id)).size, first.tasks.length + rest.tasks.length);
});

test("task.create emits task.created under the current load and the list shows it", async (t) => {
  const { model, call, daemon, events } = await loaded(t);
  const created = await call("task.create", { command_id: uuidv7(), project_id: daemon.ids.projects.kairos, title: "Write the release note", priority: "high" });
  assert.equal(created.status, "backlog");
  assert.equal(created.revision, 0);
  assert.equal(created.priority, "high");
  assert.equal(created.summary, null);
  assert.equal(created.pinned, false);
  assert.match(created.key, /^task-[0-9a-f]{12}$/);
  assert.equal(created.order_key, created.task_id);
  assert.equal(created.receipt.replayed, false);
  const body = await until(() => kspEvents(events, "task.created")[0], "task.created");
  assert.equal(body.aggregate_type, "task");
  assert.equal(body.payload.task_id, created.task_id);
  assert.ok(events.every((msg) => msg.load_id === model.current.loadId), "every event carries the load's id");
  await until(() => model.current.tasks.find((task) => task.task_id === created.task_id), "the new task in the list");
  const plan = await call("file.read", { root: { kind: "task", task_id: created.task_id }, path: "plan.md" });
  assert.match(plan.text, /Write the release note/);
});

test("task.create refuses a blank title, a long summary, a duplicate key, and an unknown project", async (t) => {
  const { call, daemon } = demo(t);
  const base = () => ({ command_id: uuidv7(), project_id: daemon.ids.projects.kairos, title: "x" });
  // As kairosd's server: a body its schema refuses is E_SCHEMA; a domain rule is E_INVALID_ARGUMENT.
  await assert.rejects(call("task.create", { ...base(), title: "  " }), failure("E_SCHEMA"));
  await assert.rejects(call("task.create", { ...base(), summary: "s".repeat(2001) }), failure("E_SCHEMA"));
  await assert.rejects(call("task.create", { ...base(), key: "KAI-091" }), failure("E_INVALID_ARGUMENT"));
  await assert.rejects(call("task.create", { ...base(), project_id: uuidv7() }), failure("E_NOT_FOUND"));
  await assert.rejects(call("task.create", { ...base(), command_id: "not-a-uuid" }), failure("E_SCHEMA"));
  assert.equal((await call("task.create", { ...base(), summary: "é".repeat(2000) })).summary.length, 2000);
});

test("task.update bumps the revision, emits task.updated, and the list re-reads the task", async (t) => {
  const { model, call, events } = await loaded(t);
  const before = model.current.tasks[0];
  const { task, receipt } = await call("task.update", { command_id: uuidv7(), task_id: before.task_id, expected_revision: before.revision, title: "Renamed", priority: "low", pinned: !before.pinned, summary: "What: a. Why: b. How: c." });
  assert.equal(task.revision, before.revision + 1);
  assert.equal(task.title, "Renamed");
  assert.equal(task.priority, "low");
  assert.equal(task.pinned, !before.pinned);
  assert.ok(task.updated_at >= before.updated_at);
  assert.equal(task.agents, undefined);
  assert.equal(receipt.type, "task.update");
  const body = await until(() => kspEvents(events, "task.updated")[0], "task.updated");
  assert.deepEqual(body.payload, { task_id: before.task_id, changed: { title: "Renamed", priority: "low", pinned: !before.pinned, summary: "What: a. Why: b. How: c." }, revision: task.revision, cause: "update" });
  await until(() => model.current.tasks.find((row) => row.task_id === before.task_id)?.title === "Renamed", "the re-read");
});

test("a stale expected_revision is E_REVISION_CONFLICT with details.current_revision and changes nothing", async (t) => {
  const { call, daemon, events } = await loaded(t);
  const taskId = daemon.ids.tasks.workbench;
  const { task } = await call("task.get", { task_id: taskId });
  await assert.rejects(call("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: task.revision - 1, title: "lost" }), (error) => {
    assert.equal(error.code, "E_REVISION_CONFLICT");
    assert.deepEqual(error.details, { current_revision: task.revision });
    return true;
  });
  const after = (await call("task.get", { task_id: taskId })).task;
  assert.equal(after.title, task.title);
  assert.equal(after.revision, task.revision);
  assert.equal(kspEvents(events, "task.updated").length, 0);
});

test("a replayed command_id answers from its receipt without a second event; a reused one conflicts", async (t) => {
  const { model, call, events } = await loaded(t);
  const before = model.current.tasks[1];
  const body = { command_id: uuidv7(), task_id: before.task_id, expected_revision: before.revision, title: "Once" };
  const first = await call("task.update", body);
  const again = await call("task.update", body);
  assert.equal(again.receipt.replayed, true);
  assert.equal(again.task.revision, first.task.revision);
  await assert.rejects(call("task.update", { ...body, title: "Twice" }), failure("E_IDEMPOTENCY_CONFLICT"));
  await until(() => kspEvents(events, "task.updated").length > 0);
  assert.equal(kspEvents(events, "task.updated").length, 1);
});

test("status rules: close leaves the open list, close-to-close is E_TASK_CLOSED, the user reopens", async (t) => {
  const { model, call } = await loaded(t);
  await model.expandClosed();
  const target = model.current.tasks[0];
  const update = async (revision, fields) => (await call("task.update", { command_id: uuidv7(), task_id: target.task_id, expected_revision: revision, ...fields })).task;
  const closed = await update(target.revision, { status: "resolved" });
  await until(() => !model.current.tasks.some((row) => row.task_id === target.task_id), "the task leaving the open list");
  await until(() => model.current.closedTasks.some((row) => row.task_id === target.task_id), "the task in Closed");
  await assert.rejects(update(closed.revision, { status: "cancelled" }), failure("E_TASK_CLOSED"));
  await assert.rejects(call("session.create", { command_id: uuidv7(), task_id: target.task_id, agent_id: null, provider: "generic", provider_options: { argv: ["/bin/zsh"] }, cols: 80, rows: 24 }), failure("E_TASK_CLOSED"));
  const reopened = await update(closed.revision, { status: "in-progress" });
  assert.equal(reopened.status, "in-progress");
  // ListModel (load.ts) re-reads only tasks already in its open list, so a
  // reopen shows after the next load; the daemon's side is what this checks.
  await model.load();
  assert.ok(model.current.tasks.some((row) => row.task_id === target.task_id), "the reopened task is open again");
});

test("task.update validates its fields", async (t) => {
  const { call, daemon } = demo(t);
  const task_id = daemon.ids.tasks.workbench;
  const { task } = await call("task.get", { task_id });
  const send = (fields) => call("task.update", { command_id: uuidv7(), task_id, expected_revision: task.revision, ...fields });
  await assert.rejects(send({}), failure("E_SCHEMA"));
  await assert.rejects(send({ priority: "urgent" }), failure("E_SCHEMA"));
  await assert.rejects(send({ status: "done" }), failure("E_SCHEMA"));
  await assert.rejects(send({ pinned: 1 }), failure("E_SCHEMA"));
  await assert.rejects(send({ title: "" }), failure("E_SCHEMA"));
  await assert.rejects(call("task.update", { command_id: uuidv7(), task_id: uuidv7(), expected_revision: 0, title: "x" }), failure("E_NOT_FOUND"));
});

test("project.create and project.add_repository reach the list through events", async (t) => {
  const { model, call } = await loaded(t);
  const project = await call("project.create", { command_id: uuidv7(), name: "Scratch", settings_scope: null });
  assert.equal(project.revision, 0);
  await until(() => model.current.projects.some((row) => row.project_id === project.project_id), "the new project");
  const root = { kind: "repository", project_id: project.project_id };
  await assert.rejects(call("file.list", { root, path: "" }), failure("E_NOT_FOUND"));
  const task = await call("task.create", { command_id: uuidv7(), project_id: project.project_id, title: "First" });
  const launch = () => call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, provider: "generic", provider_options: { argv: ["/bin/zsh"] }, cols: 80, rows: 24 });
  await assert.rejects(launch(), (error) => error.code === "E_INVALID_ARGUMENT" && /no repository/i.test(error.message));
  // The checked-in schema already refuses a relative path, as kairosd's server does.
  await assert.rejects(call("project.add_repository", { command_id: uuidv7(), project_id: project.project_id, path: "relative/path" }), failure("E_SCHEMA"));
  const added = await call("project.add_repository", { command_id: uuidv7(), project_id: project.project_id, path: "/Users/demo/scratch" });
  assert.equal(added.added, true);
  assert.equal(added.revision, 1);
  assert.ok((await call("file.list", { root, path: "" })).entries.length > 0);
  assert.ok((await launch()).session_id);
});

test("session.create adds an agent that moves from starting to running; session.terminate ends it", async (t) => {
  const { model, call, events } = await loaded(t, { transitionMs: 15 });
  const task = model.current.tasks.find((row) => row.status === "backlog");
  const made = await call("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, provider: "codex", provider_options: { binary: "/usr/local/bin/codex", argv: [] }, cols: 90, rows: 28 });
  assert.equal(made.created, true);
  assert.ok(made.agent_id && made.session_id);
  assert.equal(made.runtime_epoch, 1);
  const first = (await call("agent.get", { agent_id: made.agent_id })).agent;
  assert.equal(first.status.state, "starting");
  assert.deepEqual(first.runtime, { session_id: made.session_id, runtime_epoch: 1 });
  const agentNow = () => model.current.tasks.find((row) => row.task_id === task.task_id)?.agents.find((agent) => agent.agent_id === made.agent_id);
  await until(() => agentNow()?.status.state === "running", "running");
  assert.equal(kspEvents(events, "agent.created")[0].payload.task_id, task.task_id);
  const ended = await call("session.terminate", { command_id: uuidv7(), session_id: made.session_id, runtime_epoch: 1, grace_ms: 100 });
  assert.equal(ended.state, "terminating");
  await until(() => agentNow()?.status.state === "cancelled", "cancelled");
  const after = (await call("agent.get", { agent_id: made.agent_id })).agent;
  assert.equal(after.runtime, null);
  assert.equal(after.status.ended, "terminated");
  assert.equal(after.status_runtime.session_id, made.session_id);
  const resumed = await call("session.resume", { command_id: uuidv7(), session_id: made.session_id });
  assert.equal(resumed.runtime_epoch, 2);
});

test("session.create validates provider options", async (t) => {
  const { call, daemon } = demo(t);
  const base = (extra) => ({ command_id: uuidv7(), task_id: daemon.ids.tasks.workbench, agent_id: null, cols: 80, rows: 24, ...extra });
  await assert.rejects(call("session.create", base({ provider: "codex", provider_options: { binary: "codex" } })), failure("E_INVALID_ARGUMENT"));
  await assert.rejects(call("session.create", base({ provider: "generic", provider_options: { argv: [] } })), failure("E_INVALID_ARGUMENT"));
});

test("attention.list returns host records only; acknowledge updates the record and emits", async (t) => {
  const { model, call, daemon, events } = await loaded(t, { hostAttention: true });
  assert.equal(model.current.hostRecords.length, 1);
  await assert.rejects(call("attention.list", { scope: "agent", open: true, cursor: null, limit: 10 }), failure("E_INVALID_ARGUMENT"));
  const { agent } = await call("agent.get", { agent_id: daemon.ids.agents.blocked });
  const record = agent.attention[0];
  assert.equal(record.kind, "blocked");
  assert.equal(record.acknowledged_at, null);
  await call("attention.set", { command_id: uuidv7(), op: "acknowledge", attention_id: record.attention_id });
  await until(() => kspEvents(events, "attention.acknowledged")[0]);
  await until(() => model.current.tasks.flatMap((task) => task.agents).find((row) => row.agent_id === agent.agent_id).attention[0].acknowledged_at !== null);
  await assert.rejects(call("attention.set", { command_id: uuidv7(), op: "raise" }), failure("E_ROLE_FORBIDDEN"));
});

test("status.feedback records the shown status", async (t) => {
  const { call, daemon } = demo(t);
  const { agent } = await call("agent.get", { agent_id: daemon.ids.agents.working });
  const saved = await call("status.feedback", { agent_id: agent.agent_id, verdict: "wrong", correct: "blocked", note: null, surface: "sidebar", shown: agent.status });
  assert.ok(saved.feedback_id);
  await assert.rejects(call("status.feedback", { agent_id: agent.agent_id }), failure("E_SCHEMA"));
});

test("an unknown request type is E_UNKNOWN_TYPE, and a type outside the app allowlist warns once", async (t) => {
  const { call, warnings, daemon } = demo(t, { allowlist: new Set(["project.list"]) });
  await assert.rejects(call("task.delete", {}), failure("E_UNKNOWN_TYPE"));
  await call("project.list", { cursor: null, limit: 10 });
  await call("task.get", { task_id: daemon.ids.tasks.workbench });
  await call("task.get", { task_id: daemon.ids.tasks.workbench });
  assert.equal(warnings.filter((message) => message.includes("task.get")).length, 1);
  assert.equal(warnings.some((message) => message.includes("project.list")), false);
});

test("a dropped control connection signals reload_required and the list reloads", async (t) => {
  const { model, daemon, events } = await loaded(t);
  const first = model.current.loadId;
  daemon.dropControlConnections();
  await until(() => events.some((msg) => msg.kind === "reload_required" && msg.reason === "connection_lost"), "reload_required");
  await until(() => model.current.phase === "ready" && model.current.loadId !== first, "a new load");
});

// ---------------------------------------------------------------- files

const sha = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

test("file.list returns directories first, hides .git, honours depth, and covers every root kind", async (t) => {
  const { call, daemon } = demo(t);
  const roots = [
    { kind: "repository", project_id: daemon.ids.projects.kairos },
    { kind: "project", project_id: daemon.ids.projects.kairos },
    { kind: "task", task_id: daemon.ids.tasks.workbench },
    { kind: "workspace", agent_id: daemon.ids.agents.working },
  ];
  for (const root of roots) {
    const { entries, truncated } = await call("file.list", { root, path: "" });
    assert.equal(truncated, false);
    assert.ok(entries.length >= 3, `${root.kind} lists entries`);
    const kinds = entries.map((entry) => (entry.kind === "dir" ? 0 : 1));
    assert.deepEqual(kinds, kinds.toSorted(), `${root.kind} lists directories first`);
    assert.equal(entries.some((entry) => entry.name === ".git"), false);
    for (const entry of entries) assert.equal(typeof entry.mtime_ms, "number");
  }
  const task = await call("file.list", { root: roots[2], path: "" });
  for (const name of ["plan.md", "data.md", "agent-log.md", "context.json", "evidence"]) assert.ok(task.entries.some((entry) => entry.name === name), name);
  const deep = await call("file.list", { root: roots[0], path: "", depth: 3 });
  assert.ok(deep.entries.some((entry) => entry.path.split("/").length === 3));
  const sub = await call("file.list", { root: roots[0], path: "apps" });
  assert.ok(sub.entries.every((entry) => entry.path.startsWith("apps/")));
  await assert.rejects(call("file.list", { root: roots[0], path: "missing" }), failure("E_NOT_FOUND"));
});

test("path rules refuse traversal, .git, absolute paths, and symlinks that leave the root", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "repository", project_id: daemon.ids.projects.kairos };
  for (const path of ["../secret", "/etc/passwd", ".git/config", "a\\b"]) await assert.rejects(call("file.read", { root, path }), failure("E_PATH_TRAVERSAL"), path);
  const links = (await call("file.list", { root, path: "docs" })).entries.filter((entry) => entry.kind === "symlink");
  assert.deepEqual(links.map((entry) => entry.name), ["design-link.md", "outside-link"]);
  await assert.rejects(call("file.read", { root, path: "docs/outside-link" }), failure("E_PATH_SYMLINK"));
  assert.match((await call("file.read", { root, path: "docs/design-link.md" })).text, /^# Technical design/);
});

test("file.read reports tier, encoding, line endings, the disk revision, and byte windows", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "task", task_id: daemon.ids.tasks.workbench };
  const plan = await call("file.read", { root, path: "plan.md" });
  assert.equal(plan.tier, "full");
  assert.equal(plan.encoding, "utf-8");
  assert.equal(plan.eol, "lf");
  assert.equal(plan.truncated, false);
  assert.equal(plan.disk_revision, sha(plan.text));
  assert.equal(plan.bytes, Buffer.byteLength(plan.text));
  const window = await call("file.read", { root, path: "plan.md", offset: 2, length: 10 });
  assert.equal(window.truncated, true);
  assert.equal(window.offset, 2);
  assert.equal(window.text, Buffer.from(plan.text).subarray(2, 2 + window.length).toString());
  const repo = { kind: "repository", project_id: daemon.ids.projects.kairos };
  const binary = (await call("file.list", { root: repo, path: "", depth: 8 })).entries.find((entry) => entry.name.endsWith(".png"));
  const image = await call("file.read", { root: repo, path: binary.path });
  assert.equal(image.tier, "binary");
  assert.equal(image.text, null);
});

test("file.stat reports existence and revisions for several paths", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "task", task_id: daemon.ids.tasks.workbench };
  const plan = await call("file.read", { root, path: "plan.md" });
  const { entries } = await call("file.stat", { root, paths: ["plan.md", "nope.md", "evidence"] });
  assert.deepEqual(entries.map((entry) => [entry.path, entry.exists]), [["plan.md", true], ["nope.md", false], ["evidence", true]]);
  assert.equal(entries[0].disk_revision, plan.disk_revision);
  assert.equal(entries[1].disk_revision, null);
  for (const paths of [[], Array(65).fill("plan.md")]) await assert.rejects(call("file.stat", { root, paths }), failure("E_SCHEMA"));
});

test("file.save writes with a revision check, conflicts on a disk change, and replays by command_id", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "task", task_id: daemon.ids.tasks.workbench };
  const plan = await call("file.read", { root, path: "plan.md" });
  const body = { command_id: uuidv7(), root, path: "plan.md", text: `${plan.text}\nEdited.\n`, expected_disk_revision: plan.disk_revision };
  const saved = await call("file.save", body);
  assert.equal(saved.disk_revision, sha(body.text));
  assert.equal(saved.receipt.replayed, false);
  assert.equal((await call("file.save", body)).receipt.replayed, true);
  assert.equal((await call("file.read", { root, path: "plan.md" })).text, body.text);
  daemon.writeExternal(root, "plan.md", "changed by an agent\n");
  await assert.rejects(call("file.save", { command_id: uuidv7(), root, path: "plan.md", text: "mine", expected_disk_revision: saved.disk_revision }), (error) => {
    assert.equal(error.code, "E_REVISION_CONFLICT");
    assert.equal(error.details.disk_revision, sha("changed by an agent\n"));
    return true;
  });
});

test("file.save creates only absent files, keeps CRLF, and refuses the repository root", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "workspace", agent_id: daemon.ids.agents.working };
  const created = await call("file.save", { command_id: uuidv7(), root, path: "notes.md", text: "new\n", expected_disk_revision: null });
  assert.equal(created.bytes, 4);
  await assert.rejects(call("file.save", { command_id: uuidv7(), root, path: "notes.md", text: "again\n", expected_disk_revision: null }), failure("E_REVISION_CONFLICT"));
  await assert.rejects(call("file.save", { command_id: uuidv7(), root, path: "no/such/dir.md", text: "x", expected_disk_revision: null }), failure("E_NOT_FOUND"));
  daemon.writeExternal(root, "windows.txt", "a\r\nb\r\n");
  const crlf = await call("file.read", { root, path: "windows.txt" });
  assert.equal(crlf.eol, "crlf");
  await call("file.save", { command_id: uuidv7(), root, path: "windows.txt", text: "a\nc\n", expected_disk_revision: crlf.disk_revision });
  assert.equal((await call("file.read", { root, path: "windows.txt" })).text, "a\r\nc\r\n");
  const repo = { kind: "repository", project_id: daemon.ids.projects.kairos };
  await assert.rejects(call("file.save", { command_id: uuidv7(), root: repo, path: "README.md", text: "x", expected_disk_revision: null }), failure("E_READ_ONLY"));
});

test("long lines are counted without a CRLF's CR, large files page by byte offset, and missing roots say why", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "workspace", agent_id: daemon.ids.agents.working };
  for (const [chars, long] of [[10_000, false], [10_001, true]]) {
    daemon.writeExternal(root, "long.txt", `${"x".repeat(chars)}\r\nshort\r\n`);
    assert.equal((await call("file.read", { root, path: "long.txt" })).long_lines, long, `${chars} characters`);
  }
  const repo = { kind: "repository", project_id: daemon.ids.projects.kairos };
  assert.equal((await call("file.read", { root: repo, path: "docs/samples/minified.json" })).long_lines, true);
  // The fixture log is larger than one response: read it window by window.
  const pages = [];
  let offset = 0;
  let page;
  do {
    page = await call("file.read", { root: repo, path: "docs/samples/events.log", offset });
    assert.equal(page.truncated, true);
    assert.ok(page.length > 0 && page.length <= 196_608);
    pages.push(page);
    offset = page.offset + page.length;
  } while (offset < page.bytes);
  assert.ok(pages.length >= 2);
  assert.equal(new Set(pages.map((p) => p.disk_revision)).size, 1);
  assert.equal(sha(pages.map((p) => p.text).join("")), page.disk_revision);
  await assert.rejects(call("file.list", { root: { kind: "workspace", agent_id: uuidv7() }, path: "" }), (error) => error.code === "E_NOT_FOUND" && error.details.root_kind === "workspace");
  const project = await call("project.create", { command_id: uuidv7(), name: "Bare", settings_scope: null });
  await assert.rejects(call("file.list", { root: { kind: "repository", project_id: project.project_id }, path: "" }),
    (error) => error.code === "E_NOT_FOUND" && error.details.reason === "no_repository");
});

test("file.stat answers a refused path in its own entry and still answers the others", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "repository", project_id: daemon.ids.projects.kairos };
  const { entries } = await call("file.stat", { root, paths: ["README.md", "../secret", "docs/outside-link", "."] });
  assert.deepEqual(entries.map((entry) => [entry.path, entry.exists, entry.error?.code]), [
    ["README.md", true, undefined],
    ["../secret", false, "E_PATH_TRAVERSAL"],
    ["docs/outside-link", false, "E_PATH_SYMLINK"],
    [".", false, "E_INVALID_ARGUMENT"],
  ]);
  assert.equal(typeof entries[1].error.message, "string");
  assert.equal(entries[1].disk_revision, null);
});

test("file.list stops at the encoded byte budget, so one response fits a control frame", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "workspace", agent_id: daemon.ids.agents.working };
  for (let i = 0; i < 800; i += 1) daemon.writeExternal(root, `long-names/${String(i).padStart(4, "0")}-${"n".repeat(200)}.txt`, "x");
  const { entries, truncated } = await call("file.list", { root, path: "long-names" });
  assert.equal(truncated, true);
  assert.ok(entries.length > 400 && entries.length < 800, `${entries.length} entries`);
  assert.ok(Buffer.byteLength(JSON.stringify(entries)) <= 240_000);
});

test("file.read always makes progress, and a leading BOM stays inside the first window", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "workspace", agent_id: daemon.ids.agents.working };
  daemon.writeExternal(root, "bom.txt", "﻿a€b");
  const windows = [];
  for (let offset = 0; offset < 8;) {
    const page = await call("file.read", { root, path: "bom.txt", offset, length: 1 });
    assert.ok(page.length > 0, `no progress at ${offset}`);
    windows.push([page.offset, page.length, page.text]);
    offset = page.offset + page.length;
  }
  assert.deepEqual(windows, [[0, 3, ""], [3, 1, "a"], [4, 3, "€"], [7, 1, "b"]]);
});

test("file.save refuses a file larger than 16 MiB as read-only", async (t) => {
  const { call, daemon } = demo(t);
  const root = { kind: "workspace", agent_id: daemon.ids.agents.working };
  daemon.writeExternal(root, "huge.log", "x".repeat(16 * 1024 * 1024 + 1));
  const { disk_revision } = await call("file.read", { root, path: "huge.log", length: 1 });
  await assert.rejects(call("file.save", { command_id: uuidv7(), root, path: "huge.log", text: "short", expected_disk_revision: disk_revision }),
    (error) => error.code === "E_READ_ONLY" && error.details.reason === "size");
});

// ---------------------------------------------------------------- terminals

/** A structural terminal for ClientBinding: records writes and parses them at once. */
function recordingTerminal() {
  const writes = [];
  return {
    cols: 80, rows: 24, writes,
    parser: Object.fromEntries(["registerCsiHandler", "registerDcsHandler", "registerOscHandler"].map((name) => [name, () => ({ dispose() {} })])),
    resize(cols, rows) { this.cols = cols; this.rows = rows; },
    reset() { writes.length = 0; },
    write(bytes, done) { writes.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)); queueMicrotask(done); },
    text() { return writes.join(""); },
  };
}

/** TerminalView's port handling, over the real TerminalStream. */
async function view(t, bridge, key) {
  const port = await bridge.ksp.openTerminal(key);
  const terminal = recordingTerminal();
  const log = { gaps: [], messages: [], acks: [], lease: null };
  const stream = new TerminalStream({ key, terminal, binding: createClientBinding(terminal),
    acknowledge: (seq) => { log.acks.push(seq); port.post({ kind: "ack", through_seq: seq }); },
    snapshot: () => port.post({ kind: "snapshot", max_bytes: 4 * 1024 * 1024 }),
    reattach: () => port.post({ kind: "attach", after_seq: null }),
    gap: (reason) => log.gaps.push(reason), ready() {},
  });
  port.onMessage((msg) => {
    log.messages.push(msg);
    if (msg.kind === "attached") stream.attached(msg.mode, msg.snapshot, msg.first_seq, msg.dims);
    else if (msg.kind === "snapshot_meta") stream.snapshotMeta(msg.meta);
    else if (msg.kind === "snapshot_chunk") stream.chunk(msg.index, new Uint8Array(msg.bytes));
    else if (msg.kind === "output") stream.event({ kind: "output", seq: msg.seq, bytes: new Uint8Array(msg.bytes), replay: false });
    else if (msg.kind === "resized") stream.event({ kind: "resize", seq: msg.seq, cols: msg.cols, rows: msg.rows });
    else if (msg.kind === "exit") stream.end(msg.seq, () => { log.ended = true; });
    else if (msg.kind === "lease") log.lease = msg.lease_gen;
  });
  port.post({ kind: "attach", after_seq: null });
  port.post({ kind: "lease", takeover: false });
  t.after(async () => { port.close(); await stream.dispose(); });
  return { port, terminal, stream, log, type: (text) => { const bytes = new TextEncoder().encode(text); port.postTransfer({ kind: "input", bytes: bytes.buffer }, [bytes.buffer]); } };
}

const CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const plain = (text) => text.replace(CSI, "");

test("a terminal attaches with a verified snapshot, replays its transcript, takes input, and resizes without gaps", async (t) => {
  const { bridge, call, daemon } = demo(t);
  const { agent } = await call("agent.get", { agent_id: daemon.ids.agents.working });
  const v = await view(t, bridge, agent.runtime);
  await until(() => v.stream.ready && v.log.lease !== null, "attach and lease");
  assert.equal(v.stream.faithful, true);
  await until(() => plain(v.terminal.text()).includes(daemon.transcriptTail(agent.runtime.session_id)), "the whole transcript");
  v.type("echo hi\r");
  await until(() => plain(v.terminal.text()).includes('received "echo hi"'), "the demo reply");
  v.port.post({ kind: "resize", cols: 120, rows: 40 });
  await until(() => v.terminal.cols === 120 && v.terminal.rows === 40, "resize");
  v.type("x");
  await until(() => v.log.acks.length > 3 && plain(v.terminal.text()).endsWith("x"), "echo after resize");
  assert.deepEqual(v.log.gaps, []);
  // A second view of the same session gets the history in its snapshot and is refused the lease.
  const other = await view(t, bridge, agent.runtime);
  await until(() => other.stream.ready, "second attach");
  await until(() => other.log.messages.some((msg) => msg.kind === "lease_error"), "lease held");
  assert.match(plain(other.terminal.text()), /received "echo hi"/);
  assert.equal(other.terminal.cols, 120);
  v.port.close();
  other.port.post({ kind: "lease", takeover: false });
  await until(() => other.log.lease !== null, "the lease after the first view closed");
});

test("a view opened while a new session is still starting shows its prompt once it runs, and takes input", async (t) => {
  const { bridge, call, daemon } = demo(t, { transitionMs: 60 });
  const made = await call("session.create", { command_id: uuidv7(), task_id: daemon.ids.tasks.release, agent_id: null, provider: "generic", provider_options: { argv: ["/bin/zsh", "-l"] }, cols: 80, rows: 24 });
  // App opens the new agent's terminal at once, before the runtime is running.
  const v = await view(t, bridge, { session_id: made.session_id, runtime_epoch: made.runtime_epoch });
  await until(() => v.stream.ready && v.log.lease !== null, "attach and lease");
  assert.match(plain(v.terminal.text()), /\$ \/bin\/zsh -l/);
  await until(() => plain(v.terminal.text()).endsWith("$ "), "the prompt after the session runs");
  v.type("pwd\r");
  await until(() => plain(v.terminal.text()).includes('received "pwd"'), "the demo reply");
  assert.deepEqual(v.log.gaps, []);
});

test("terminating a session sends exit to its open view; a stale epoch is refused", async (t) => {
  const { bridge, call, daemon } = demo(t);
  const { agent } = await call("agent.get", { agent_id: daemon.ids.agents.idle });
  const v = await view(t, bridge, agent.runtime);
  await until(() => v.stream.ready);
  await call("session.terminate", { command_id: uuidv7(), ...agent.runtime, grace_ms: 10 });
  await until(() => v.log.ended, "exit");
  const stale = await view(t, bridge, { session_id: agent.runtime.session_id, runtime_epoch: agent.runtime.runtime_epoch + 5 });
  await until(() => stale.log.messages.some((msg) => msg.kind === "error" && msg.code === "E_STALE_EPOCH"), "stale epoch");
});

test("the empty scenario has no projects, and every fixture agent runtime opens", async (t) => {
  const empty = demo(t, { empty: true });
  assert.deepEqual((await empty.call("project.list", { cursor: null, limit: 10 })).projects, []);
  const { bridge, call, daemon } = demo(t);
  for (const agentId of Object.values(daemon.ids.agents)) {
    const { agent } = await call("agent.get", { agent_id: agentId });
    if (agent.runtime === null) continue;
    const v = await view(t, bridge, agent.runtime);
    await until(() => v.stream.ready, `attach ${agentId}`);
    assert.ok(v.terminal.text().length > 40);
  }
});

test("fixture transcripts fit a narrow terminal panel (60 columns), so boxes never wrap", () => {
  for (const agent of createFixtures({ now: () => NOW }).agents) {
    if (agent.transcript === null) continue;
    for (const line of [...agent.transcript.screen, ...agent.transcript.stream]) {
      assert.ok([...plain(line)].length <= 60, `${agent.alias}: ${[...plain(line)].length} columns: ${plain(line)}`);
    }
  }
});

test("fixture ages are relative to the injected clock", async (t) => {
  const { call, daemon } = demo(t, { now: () => NOW });
  const { agent } = await call("agent.get", { agent_id: daemon.ids.agents.working });
  assert.ok(NOW - Date.parse(agent.status.confirmed_at) < 60_000);
});

test("KAI-091 lane 10: fixture agents carry titles and descriptions, and agent.update renames with kairosd's rules", async (t) => {
  const { model, call, daemon, events, warnings } = await loaded(t);
  const agents = model.current.tasks.flatMap((task) => task.agents ?? []);
  const working = agents.find((agent) => agent.agent_id === daemon.ids.agents.working);
  assert.deepEqual([working.title, working.revision], ["Queue rail order keys", 0]);
  assert.equal(agents.find((agent) => agent.agent_id === daemon.ids.agents.idle).title, null, "an unnamed fixture shows the short-ID fallback");
  const body = { command_id: uuidv7(), agent_id: working.agent_id, expected_revision: 0, title: "Order keys", description: null };
  const { agent, receipt } = await call("agent.update", body);
  assert.deepEqual([agent.title, agent.description, agent.revision, receipt.type], ["Order keys", null, 1, "agent.update"]);
  const again = await call("agent.update", body);
  assert.equal(again.receipt.replayed, true);
  const event = await until(() => kspEvents(events, "agent.updated")[0], "agent.updated");
  assert.deepEqual(event.payload, { agent_id: working.agent_id, task_id: working.task_id, changed: { title: "Order keys", description: null }, revision: 1, cause: "update" });
  await until(() => model.current.tasks.flatMap((task) => task.agents ?? []).find((a) => a.agent_id === working.agent_id)?.title === "Order keys", "the re-read");
  await assert.rejects(call("agent.update", { command_id: uuidv7(), agent_id: working.agent_id, expected_revision: 0, title: "Lost" }), (error) => {
    assert.equal(error.code, "E_REVISION_CONFLICT"); assert.deepEqual(error.details, { current_revision: 1 }); return true;
  });
  const same = await call("agent.update", { command_id: uuidv7(), agent_id: working.agent_id, expected_revision: 1, title: "Order keys" });
  assert.equal(same.agent.revision, 1, "an unchanged value is a no-op");
  assert.equal(kspEvents(events, "agent.updated").length, 1);
  await assert.rejects(call("agent.update", { command_id: uuidv7(), agent_id: working.agent_id, expected_revision: 1, title: "x".repeat(81) }), failure("E_SCHEMA"));
  assert.deepEqual(warnings.filter((message) => message.includes("allowlist")), [], "agent.update is on the desktop allowlist");
});
