// KAI-125 lane B: `kairos agent update --resolve completed|closed|archived` and `--reopen` over
// the real authenticated protocol (strict sends) and real storage. Each is one agent.update with
// a journaled receipt; the receipt text shows the resolution; bad flags send nothing.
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

test("agent update --resolve and --reopen: receipts, resolution in the receipt text, revision bumps", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const { task } = await seed(f.store);
  const { agent_id } = await f.store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  const resolved = await command(f.support, ["agent", "update", agent_id, "--revision", "0", "--resolve", "completed", "--json"]);
  assert.equal(resolved.code, EXIT.ok, resolved.err);
  const result = resolved.json();
  assert.equal(result.receipt.type, "agent.update"); assert.equal(result.receipt.replayed, false); assert.equal(result.journaled, true);
  const agent = result.response.body.agent;
  assert.deepEqual([agent.resolution, agent.revision], ["completed", 1]);
  assert.match(agent.resolved_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  const archived = await command(f.support, ["agent", "update", agent_id, "--revision", "1", "--resolve", "archived"]);
  assert.equal(archived.code, EXIT.ok, archived.err);
  assert.match(archived.out, /^  resolution  archived$/m); assert.match(archived.out, /^  resolved_at \d{4}-/m); assert.match(archived.out, /^  revision    2$/m);

  const reopened = await command(f.support, ["agent", "update", agent_id, "--revision", "2", "--reopen"]);
  assert.equal(reopened.code, EXIT.ok, reopened.err);
  assert.match(reopened.out, /^  resolution  \(open\)$/m); assert.doesNotMatch(reopened.out, /resolved_at/); assert.match(reopened.out, /^  revision    3$/m);
  const [row] = await f.store.all("SELECT resolution, resolved_at, revision FROM agents WHERE id = ?", agent_id);
  assert.deepEqual(row, { resolution: null, resolved_at: null, revision: 3 });
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("--resolve with --reopen, or an unknown resolution, is a usage error and sends nothing", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
  for (const [args, message] of [
    [["agent", "update", id, "--revision", "0", "--resolve", "completed", "--reopen"], /--resolve or --reopen/],
    [["agent", "update", id, "--revision", "0", "--resolve", "done"], /--resolve takes completed, closed, archived/],
    [["agent", "update", id, "--resolve", "closed"], /--revision is required/],
  ]) {
    const result = await command(f.support, args);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
    assert.match(result.err, message);
  }
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 0);
});
