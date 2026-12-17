// CLI setup over real authenticated protocol and real storage. Host/model
// continuity acceptance is separate and cannot be claimed from these cases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { APP_PROJECT_ID } from "@kairos/domain";
import { uuidv7 } from "@kairos/storage";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
async function command(support, args, extra = {}) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, ...extra });
  return { code, out, err, json: () => JSON.parse(out) };
}
test("first project, repository and task can be created and listed entirely through CLI journals and authenticated receipts", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t); const files = scratch("kairos-cli-setup-"); t.after(() => files.cleanup()); const repo = makeRepo(files.dir);
  const created = await command(f.support, ["project", "create", "--name", "My project", "--json"]);
  assert.equal(created.code, EXIT.ok, created.err); const project = created.json();
  assert.equal(project.receipt.type, "project.create"); assert.equal(project.receipt.replayed, false); assert.equal(project.journaled, true);
  const linked = await command(f.support, ["project", "add-repository", project.response.body.project_id, "--path", repo.primary, "--json"]);
  assert.equal(linked.code, EXIT.ok, linked.err); assert.equal(linked.json().response.body.added, true);
  const task = await command(f.support, ["task", "create", "--project", project.response.body.project_id, "--title", "First task", "--key", "MY-1", "--json"]);
  assert.equal(task.code, EXIT.ok, task.err); assert.equal(task.json().response.body.key, "MY-1");
  const projects = await command(f.support, ["project", "list", "--json"]);
  assert.deepEqual(projects.json().projects, [{ project_id: APP_PROJECT_ID, name: "All", task_prefix: "ALL" }, { project_id: project.response.body.project_id, name: "My project" }]);
  const tasks = await command(f.support, ["task", "list", "--project", project.response.body.project_id, "--json"]);
  assert.equal(tasks.json().tasks[0].task_id, task.json().response.body.task_id);
  const rows = await f.store.all("SELECT client_role FROM command_receipts");
  assert.equal(rows.length, 3); assert.ok(rows.every((row) => row.client_role === "cli"));
  for (const result of [project, linked.json(), task.json()]) {
    const journal = JSON.parse(readFileSync(join(f.support, "cli", "commands", `${result.command_id}.json`), "utf8"));
    assert.equal(journal.status, "done"); assert.equal(journal.response.body.receipt.command_id, result.command_id);
  }
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});
test("setup CLI retry replays and changed body refuses once without replacing the original journal", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t); const id = uuidv7();
  const original = await command(f.support, ["project", "create", "--name", "Original", "--command-id", id, "--json"]);
  assert.equal(original.code, EXIT.ok, original.err);
  const replay = await command(f.support, ["retry", id]);
  assert.equal(replay.code, EXIT.ok, replay.err); assert.match(replay.out, /replayed    yes/); assert.ok(replay.out.includes(id));
  const path = join(f.support, "cli", "commands", `${id}.json`); const bytes = readFileSync(path);
  const conflict = await command(f.support, ["project", "create", "--name", "Changed", "--command-id", id]);
  assert.equal(conflict.code, EXIT.refused); assert.match(conflict.err, /E_IDEMPOTENCY_CONFLICT/); assert.match(conflict.err, /^  attempts    1$/m);
  assert.deepEqual(readFileSync(path), bytes); assert.equal((await f.store.all("SELECT * FROM projects WHERE id <> ?", [APP_PROJECT_ID])).length, 1);
});
test("setup CLI paging and text output retain task keys and names", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  for (const name of ["Alpha", "Beta", "Gamma"]) assert.equal((await command(f.support, ["project", "create", "--name", name])).code, EXIT.ok);
  const listed = await command(f.support, ["project", "list", "--limit", "1", "--all", "--json"]);
  assert.deepEqual(listed.json().projects.map((p) => p.name), ["All", "Alpha", "Beta", "Gamma"]); assert.equal(listed.json().next_cursor, null);
  const id = listed.json().projects[1].project_id;
  const created = await command(f.support, ["task", "create", "--project", id, "--title", "Readable", "--key", "READ-1"]);
  assert.equal(created.code, EXIT.ok, created.err); assert.match(created.out, /READ-1/);
  const text = await command(f.support, ["task", "list", "--project", id]); assert.match(text.out, /READ-1  backlog  Readable/);
});
test("setup protocol rejects unauthenticated, readonly and recovering writes without creating a project", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const invalid = await f.connect({ token: "not-the-token" }); assert.equal(invalid.hello.error.code, "E_AUTH");
  const readonly = await f.connect({ protocol: { major: 0, minor: 0 } });
  assert.equal((await readonly.client.request("project.create", { command_id: uuidv7(), name: "Denied" })).error.code, "E_PROTOCOL_MAJOR");
  const active = await f.connect(); f.state("recovering");
  assert.equal((await active.client.request("project.create", { command_id: uuidv7(), name: "Not ready" })).error.code, "E_NOT_READY");
  assert.equal((await f.store.all("SELECT * FROM projects WHERE id <> ?", [APP_PROJECT_ID])).length, 0);
});
test("setup CLI usage errors happen before connection or journal creation", async () => {
  for (const args of [["project", "create"], ["task", "create", "--project", uuidv7()], ["project", "add-repository", uuidv7()], ["task", "list", "--limit", "501"], ["project", "create", "--name", "X", "--", "/bin/cat"]]) {
    const r = await command("/nonexistent/setup-test", args); assert.equal(r.code, EXIT.usage, r.err);
  }
});
