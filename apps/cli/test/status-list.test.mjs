// Prepared command-path checks against the stable additive identity contract.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";
import { agent, snapshot, KEY, TASK } from "./status-fixtures.mjs";

test("task-scoped text lists join one snapshot after paging; JSON keeps the original session response", async (t) => {
  const snapshots = new Map([[TASK, snapshot()]]);
  const fake = await startFake(t, { taskSnapshots: snapshots });
  fake.seed({ task_id: TASK, ...KEY, runtime_epoch: 1, state: "exited" });
  fake.seed({ task_id: TASK, ...KEY });
  const text = await cli(run, ["session", "list", "--task", TASK, "--all", "--limit", "1", "--support", fake.support]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.deepEqual(fake.taskReads, [TASK], "one optional identity read for all pages");
  assert.match(text.out, /idle · hook · unverified/);
  assert.match(text.out, /exited · kairosd · age unknown/, "the prior epoch cannot inherit the current status");
  const json = await cli(run, ["session", "list", "--task", TASK, "--all", "--json", "--support", fake.support]);
  assert.equal(json.code, EXIT.ok, json.err);
  assert.deepEqual(Object.keys(json.json()), ["sessions", "next_cursor"]);
  assert.equal(json.json().sessions.find((s) => s.runtime_epoch === 2).state, "running");
  assert.equal(json.json().sessions.some((s) => Object.hasOwn(s, "status")), false);
  assert.deepEqual(fake.taskReads, [TASK], "JSON does not fetch a text-only enrichment");
});

test("unfiltered text and wrong-generation snapshots cannot claim hook status", async (t) => {
  const fake = await startFake(t, { taskSnapshots: new Map([[TASK, snapshot([agent({ status_runtime: { ...KEY, runtime_epoch: 99, runtime_id: "0193a6f0-7c1e-7201-9b3c-4d5e6f708103" } })])]]) });
  fake.seed({ task_id: TASK, ...KEY });
  const unfiltered = await cli(run, ["session", "list", "--support", fake.support]);
  assert.equal(unfiltered.code, EXIT.ok, unfiltered.err);
  assert.deepEqual(fake.taskReads, []);
  assert.match(unfiltered.out, /running · kairosd · age unknown/);
  const mismatched = await cli(run, ["session", "list", "--task", TASK, "--support", fake.support]);
  assert.equal(mismatched.code, EXIT.ok, mismatched.err);
  assert.match(mismatched.out, /running · kairosd · age unknown/);
  assert.doesNotMatch(mismatched.out, /waiting_input|hook ·/);
});

test("a daemon without task snapshots retains its legacy text output", async (t) => {
  const fake = await startFake(t);
  fake.seed({ task_id: TASK, ...KEY });
  const text = await cli(run, ["session", "list", "--task", TASK, "--support", fake.support]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /running · kairosd · age unknown/);
});
