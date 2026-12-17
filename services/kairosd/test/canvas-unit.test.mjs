// M19 canvas service units (KAI-116): a hook connection's report token reaches only its own
// task, and the library sink calls library.commit when (and only when) that handler exists.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCanvasService, registryLibrarySink } from "../dist/canvas/index.js";
import { HandlerRegistry, KspFailure } from "../dist/ksp/handlers.js";

const TASKS = [
  { id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191", key: "OWN-1", project_id: "p" },
  { id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708192", key: "OTHER-2", project_id: "p" },
];
function service(t) {
  const support = mkdtempSync(join(tmpdir(), "canvas-unit-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const storage = { async query(_name, { ref }) { return TASKS.find((task) => task.id === ref || task.key.toUpperCase() === String(ref).toUpperCase()) ?? null; } };
  const receipted = async (_type, _raw, _fields, _role, effect) => effect();
  const file = join(support, "m.html");
  writeFileSync(file, "<h1>x</h1>");
  return { canvas: createCanvasService({ support, storage, receipted }), file };
}
const hook = { role: "hook", binding: { kind: "report", task_id: TASKS[0].id, agent_id: "a", session_id: "s", runtime_epoch: 1 } };
const code = async (promise) => {
  try {
    await promise;
    return "ok";
  } catch (error) {
    assert.ok(error instanceof KspFailure, String(error));
    return error.error.code;
  }
};

test("a report token opens canvases in its own task by default and cannot name another task", async (t) => {
  const { canvas, file } = service(t);
  const opened = await canvas.open(hook, { command_id: "x", path: file });
  assert.equal(opened.session.task_key, "OWN-1");
  assert.equal(await code(canvas.open(hook, { command_id: "x", path: file, task: "own-1" })), "ok");
  assert.equal(await code(canvas.open(hook, { command_id: "x", path: file, task: "OTHER-2" })), "E_RUNTIME_TOKEN");
  assert.equal(await code(canvas.list(hook, { task: TASKS[1].id })), "E_RUNTIME_TOKEN");
  assert.equal(await code(canvas.open({ role: "hook", binding: null }, { command_id: "x", path: file })), "E_RUNTIME_TOKEN");
  assert.equal(await code(canvas.open({ role: "cli", binding: null }, { command_id: "x", path: file })), "E_INVALID_ARGUMENT", "cli must name the task");
  assert.equal(await code(canvas.get(hook, { key: opened.session.key })), "ok");
  assert.equal(await code(canvas.get({ role: "cli", binding: null }, { key: opened.session.key })), "ok", "a key alone is found in any task");
});

test("the library sink records pending without library.commit and calls it once registered", async () => {
  const handlers = new HandlerRegistry();
  const sink = registryLibrarySink(handlers, () => "0193a6f0-7c1e-7d2a-9b3c-4d5e6f7081a0");
  const input = { task_id: TASKS[0].id, kind: "prototype", relative_path: "prototypes/m.html", path: "/w/m.edited.html", label: "M" };
  assert.equal((await sink(input)).status, "pending");
  let seen = null;
  handlers.register("library.commit", async (request, body) => {
    seen = { role: request.role, body };
    return { artifact: { id: "art-1" }, deduplicated: false };
  });
  assert.deepEqual(await sink(input), { status: "committed", artifact_id: "art-1", reason: null });
  assert.equal(seen.role, "desktop");
  assert.deepEqual(seen.body, { command_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f7081a0", ...input });
  const failing = new HandlerRegistry();
  failing.register("library.commit", async () => {
    throw new KspFailure({ code: "E_SECRET_DETECTED", message: "a credential", retryable: false });
  });
  const failed = await registryLibrarySink(failing, () => "id")(input);
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /E_SECRET_DETECTED/);
});
