// KAI-119, outline 3.4: `kairos task update --archive / --unarchive` over the real authenticated
// protocol (strict sends) and real storage. Each is one task.update with a journaled receipt;
// the status never changes; both flags at once is a usage error that sends nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("task update --archive and --unarchive: receipts, archived in the receipt text, status kept", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const project = (await command(f.support, ["project", "create", "--name", "Queue", "--json"])).json().response.body;
  const task = (await command(f.support, ["task", "create", "--project", project.project_id, "--title", "Done work", "--key", "ARC-1", "--json"])).json().response.body;
  assert.equal(task.archived, false);
  const resolved = await command(f.support, ["task", "update", task.task_id, "--revision", "0", "--status", "resolved", "--json"]);
  assert.equal(resolved.code, EXIT.ok, resolved.err);

  const archived = await command(f.support, ["task", "update", task.task_id, "--revision", "1", "--archive", "--json"]);
  assert.equal(archived.code, EXIT.ok, archived.err);
  const result = archived.json();
  assert.equal(result.receipt.type, "task.update"); assert.equal(result.receipt.replayed, false); assert.equal(result.journaled, true);
  assert.deepEqual([result.response.body.task.archived, result.response.body.task.status, result.response.body.task.revision], [true, "resolved", 2]);

  const text = await command(f.support, ["task", "update", task.task_id, "--revision", "2", "--unarchive"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /^  archived    no$/m); assert.match(text.out, /^  status      resolved$/m); assert.match(text.out, /^  revision    3$/m);
  const [row] = await f.store.all("SELECT status, archived, revision FROM tasks WHERE id = ?", task.task_id);
  assert.deepEqual(row, { status: "resolved", archived: 0, revision: 3 });
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("--archive with --unarchive is a usage error and sends nothing", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const result = await command(f.support, ["task", "update", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708193", "--revision", "0", "--archive", "--unarchive"]);
  assert.equal(result.code, EXIT.usage, result.err);
  assert.match(result.err, /--archive or --unarchive/);
});
