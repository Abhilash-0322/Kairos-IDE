// KAI-095 reconciliation: one task.update (KAI-091 lane 1's setup mutation) carries KAI-088
// lane B's closed-status cleanup trigger. Real setup storage; the cleanup runtime is a stub that
// records the task it was asked to clean.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { cleanupTaskTrigger } from "../dist/ksp/cleanup-register.js";
import { cleanupKspSource } from "../dist/ksp/cleanup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";

const human = { role: "cli", readonly: false, binding: null };
const errorCode = (code) => (error) => error.error?.code === code;

async function fixture(t, { ready = true, fails = null } = {}) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const cleaned = [];
  const runtime = {
    async cleanupTask(taskId) {
      cleaned.push(taskId);
      if (fails !== null) throw Object.assign(new Error("archive failed"), { code: fails });
      return { plan_id: uuidv7(), items: [{ workspace_id: uuidv7(), outcome: "done", code: null }] };
    },
  };
  const state = { ready, source: cleanupKspSource(runtime, uuidv7) };
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "task-update-cleanup", gitPath: "/usr/bin/git", env: process.env }),
    cleanupTaskTrigger(() => state.source, () => state.ready));
  const mutation = (type, body) => handlers.get(type).handler(human, { ...body, command_id: uuidv7() });
  const project = await mutation("project.create", { name: "Cleanup trigger" });
  const task = await mutation("task.create", { project_id: project.project_id, title: "Close me" });
  return { mutation, task, cleaned, state };
}

test("a resolve answers { task, receipt, cleanup } and cleans the resolved task", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const updated = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, status: "resolved" });
  assert.equal(updated.task.status, "resolved");
  assert.equal(updated.receipt.type, "task.update");
  assert.deepEqual(f.cleaned, [f.task.task_id]);
  assert.equal(updated.cleanup.error, null);
  assert.equal(updated.cleanup.items[0].outcome, "done");
});

test("edits that do not close the task never run cleanup and carry no cleanup field", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const pinned = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, pinned: true, status: "in-progress" });
  assert.equal(pinned.task.pinned, true);
  assert.equal("cleanup" in pinned, false);
  assert.deepEqual(f.cleaned, []);
});

test("while kairosd recovers, a resolve is refused before it commits; other edits go through", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, { ready: false });
  await assert.rejects(f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, status: "cancelled" }), errorCode("E_NOT_READY"));
  const renamed = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, title: "Renamed during recovery" });
  assert.equal(renamed.task.revision, 1, "the refused cancel did not commit");
  assert.equal(renamed.task.status, "backlog");
  f.state.ready = true;
  const cancelled = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 1, status: "cancelled" });
  assert.equal(cancelled.task.status, "cancelled");
  assert.deepEqual(f.cleaned, [f.task.task_id]);
});

test("a cleanup failure keeps the committed resolve and reports the error beside it", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, { fails: "E_ARCHIVE_FAILED" });
  const updated = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, status: "resolved" });
  assert.equal(updated.task.status, "resolved");
  assert.deepEqual(updated.cleanup, { plan_id: null, items: [], error: { code: "E_ARCHIVE_FAILED", message: "archive failed" } });
});
