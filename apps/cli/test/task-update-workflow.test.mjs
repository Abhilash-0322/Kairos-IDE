// KAI-091 lane 1: `kairos task update` and the task-card flags on `task create`, over the real
// authenticated protocol (strict sends) and real storage. Host acceptance is separate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("task create takes summary and priority; task update edits card fields with a receipt and refuses a stale revision", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const project = (await command(f.support, ["project", "create", "--name", "Cards", "--json"])).json().response.body;
  const created = await command(f.support, ["task", "create", "--project", project.project_id, "--title", "Card", "--key", "CARD-1", "--summary", "What and why", "--priority", "high", "--json"]);
  assert.equal(created.code, EXIT.ok, created.err);
  const task = created.json().response.body;
  assert.deepEqual([task.summary, task.priority, task.pinned, task.revision], ["What and why", "high", false, 0]);

  const updated = await command(f.support, ["task", "update", task.task_id, "--revision", "0", "--title", "Card v2", "--pin", "--priority", "critical", "--status", "in-progress", "--json"]);
  assert.equal(updated.code, EXIT.ok, updated.err);
  const result = updated.json();
  assert.equal(result.receipt.type, "task.update"); assert.equal(result.receipt.replayed, false); assert.equal(result.journaled, true);
  assert.deepEqual([result.response.body.task.title, result.response.body.task.pinned, result.response.body.task.priority, result.response.body.task.status, result.response.body.task.revision], ["Card v2", true, "critical", "in-progress", 1]);
  const journal = JSON.parse(readFileSync(join(f.support, "cli", "commands", `${result.command_id}.json`), "utf8"));
  assert.equal(journal.status, "done"); assert.equal(journal.body.expected_revision, 0);

  const text = await command(f.support, ["task", "update", task.task_id, "--revision", "1", "--clear-summary", "--unpin"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /^  pinned      no$/m); assert.match(text.out, /^  revision    2$/m); assert.match(text.out, /^  key         CARD-1$/m);
  const replay = await command(f.support, ["retry", result.command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err); assert.match(replay.out, /replayed    yes/); assert.match(replay.out, /^  revision    1$/m);

  const listed = await command(f.support, ["task", "list", "--project", project.project_id]);
  assert.match(listed.out, /task_id +rev +key/); assert.ok(listed.out.includes(`${task.task_id}  2  CARD-1  in-progress  Card v2`), listed.out);
  const stale = await command(f.support, ["task", "update", task.task_id, "--revision", "0", "--title", "Stale"]);
  assert.equal(stale.code, EXIT.refused); assert.match(stale.err, /E_REVISION_CONFLICT/);
  const [row] = await f.store.all("SELECT title, summary, pinned, revision FROM tasks WHERE id = ?", task.task_id);
  assert.deepEqual(row, { title: "Card v2", summary: null, pinned: 0, revision: 2 });
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

// KAI-179: however a task is made, writing its context comes next; text output says where.
test("task create ends with the context step and the plan's path; --json is unchanged", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const project = (await command(f.support, ["project", "create", "--name", "Ctx", "--json"])).json().response.body;
  const text = await command(f.support, ["task", "create", "--project", project.project_id, "--title", "Planned", "--key", "CTX-1"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /^  key         CTX-1$/m);
  assert.ok(text.out.includes(`next        write the task's context before work starts: What, Why, How, and Success criteria in ${join(f.support, "tasks", "CTX-1", "plan.md")}`), text.out);
  const json = await command(f.support, ["task", "create", "--project", project.project_id, "--title", "Planned 2", "--key", "CTX-2", "--json"]);
  assert.equal(json.code, EXIT.ok, json.err);
  assert.equal(json.json().response.body.key, "CTX-2");
  assert.ok(!json.out.includes("next "), "JSON output carries no prose");
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("task update usage errors never send a request", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708193";
  for (const args of [
    ["task", "update", id, "--title", "No revision"],
    ["task", "update", id, "--revision", "0"],
    ["task", "update", "--revision", "0", "--title", "No id"],
    ["task", "update", id, "--revision", "-1", "--title", "x"],
    ["task", "update", id, "--revision", "0", "--pin", "--unpin"],
    ["task", "update", id, "--revision", "0", "--summary", "x", "--clear-summary"],
  ]) {
    const result = await command(f.support, args);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
  }
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 0);
});
