// KAI-091 lane 10: `kairos agent update` over the real authenticated protocol (strict sends)
// and real storage, beside lane 1's task update workflow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";
import { seed } from "../../../services/kairosd/test/identity-helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("agent update renames and redescribes with a receipt, clears a label, replays, and refuses a stale revision", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const { task } = await seed(f.store);
  const { agent_id } = await f.store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  const updated = await command(f.support, ["agent", "update", agent_id, "--revision", "0", "--title", "Review diff", "--description", "Builds the diff panel.", "--json"]);
  assert.equal(updated.code, EXIT.ok, updated.err);
  const result = updated.json();
  assert.equal(result.receipt.type, "agent.update"); assert.equal(result.receipt.replayed, false); assert.equal(result.journaled, true);
  assert.deepEqual([result.response.body.agent.title, result.response.body.agent.description, result.response.body.agent.revision], ["Review diff", "Builds the diff panel.", 1]);

  const text = await command(f.support, ["agent", "update", agent_id, "--revision", "1", "--clear-description"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /^  title       Review diff$/m); assert.match(text.out, /^  description \(none\)$/m); assert.match(text.out, /^  revision    2$/m);
  const replay = await command(f.support, ["retry", result.command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err); assert.match(replay.out, /replayed    yes/); assert.match(replay.out, /^  revision    1$/m);
  const stale = await command(f.support, ["agent", "update", agent_id, "--revision", "0", "--title", "Stale"]);
  assert.equal(stale.code, EXIT.refused); assert.match(stale.err, /E_REVISION_CONFLICT/);
  const [row] = await f.store.all("SELECT title, description, revision FROM agents WHERE id = ?", agent_id);
  assert.deepEqual(row, { title: "Review diff", description: null, revision: 2 });
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("agent update usage errors never send a request", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
  for (const args of [
    ["agent", "update", id, "--title", "No revision"],
    ["agent", "update", id, "--revision", "0"],
    ["agent", "update", "--revision", "0", "--title", "No id"],
    ["agent", "update", id, "--revision", "0", "--title", "x", "--clear-title"],
    ["agent", "update", id, "--revision", "0", "--description", "x", "--clear-description"],
    ["agent", "rename", id],
  ]) {
    const result = await command(f.support, args);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
  }
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 0);
});

test("agent role moves the orchestrator role at the revision read now, and refuses a bad role before sending (KAI-236)", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const { task } = await seed(f.store);
  const launch = () => f.store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  const a = (await launch()).agent_id, b = (await launch()).agent_id;
  const made = await command(f.support, ["agent", "role", a, "orchestrator"]);
  assert.equal(made.code, EXIT.ok, made.err); assert.match(made.out, /^  role        orchestrator$/m);
  const moved = await command(f.support, ["agent", "role", b, "orchestrator", "--from", a, "--json"]);
  assert.equal(moved.code, EXIT.ok, moved.err);
  const roles = async () => Object.fromEntries((await f.store.all("SELECT id, role FROM agents")).map((r) => [r.id, r.role]));
  assert.deepEqual(await roles(), { [a]: "engineering", [b]: "orchestrator" });
  const stale = await command(f.support, ["agent", "role", a, "orchestrator", "--from", a]);
  assert.equal(stale.code, EXIT.refused, stale.err);
  for (const args of [[a], [a, "boss"], ["nope", "orchestrator"], [a, "engineering", "--from", b], [a, "orchestrator", "--from", "nope"]]) {
    const result = await command(f.support, ["agent", "role", ...args]);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
  }
  assert.deepEqual(await roles(), { [a]: "engineering", [b]: "orchestrator" });
});
