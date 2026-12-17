// KAI-104: `kairos agent activity` over the real authenticated protocol (strict sends) and real
// storage: set a phrase, replay it, clear it, and usage errors that never send a request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";
import { seed } from "../../../services/kairosd/test/identity-helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  // Flags go before a `--`, which ends them.
  const at = args.indexOf("--");
  const argv = at === -1 ? [...args, "--support", support] : [...args.slice(0, at), "--support", support, ...args.slice(at)];
  const code = await run(argv, { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("agent activity sets the line with a receipt, replays, clears, and refuses an over-long phrase", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const { task } = await seed(f.store);
  const { agent_id } = await f.store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic", provider_options: { argv: ["claude", "--model", "opus"] } });
  const set = await command(f.support, ["agent", "activity", agent_id, "creating pipeline filter…", "--json"]);
  assert.equal(set.code, EXIT.ok, set.err);
  const result = set.json();
  assert.equal(result.receipt.type, "agent.activity"); assert.equal(result.receipt.replayed, false); assert.equal(result.journaled, true);
  const agent = result.response.body.agent;
  assert.deepEqual([agent.activity, agent.revision, agent.cli, agent.model], ["creating pipeline filter…", 0, "claude", "opus"]);

  const replay = await command(f.support, ["retry", result.command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err); assert.match(replay.out, /replayed    yes/); assert.match(replay.out, /^  activity    creating pipeline filter…$/m);
  // A phrase that starts with "-" goes after `--`.
  const dashed = await command(f.support, ["agent", "activity", agent_id, "--", "-x flag cleanup"]);
  assert.equal(dashed.code, EXIT.ok, dashed.err); assert.match(dashed.out, /^  activity    -x flag cleanup$/m);
  const cleared = await command(f.support, ["agent", "activity", agent_id, "--clear"]);
  assert.equal(cleared.code, EXIT.ok, cleared.err); assert.match(cleared.out, /^  activity    \(none\)$/m);
  const long = await command(f.support, ["agent", "activity", agent_id, "x".repeat(61)]);
  assert.equal(long.code, EXIT.refused); assert.match(long.err, /E_INVALID_ARGUMENT/);
  const [row] = await f.store.all("SELECT activity, revision FROM agents WHERE id = ?", agent_id);
  assert.deepEqual(row, { activity: null, revision: 0 });
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("agent activity usage errors never send a request", { timeout: 60_000 }, async (t) => {
  const f = await setupEndpoint(t);
  const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
  for (const args of [
    ["agent", "activity"],
    ["agent", "activity", id],
    ["agent", "activity", id, "two", "words"],
    ["agent", "activity", id, "phrase", "--clear"],
    ["agent", "activity", id, "--revision", "0", "phrase"],
  ]) {
    const result = await command(f.support, args);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
  }
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 0);
});
