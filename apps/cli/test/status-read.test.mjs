// Source preparation only; do not execute before the reviewed dependency and slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { KspRequestError, TransportError } from "@kairos/cli";
import { readTaskStatuses } from "../dist/status-read.js";
import { sessionStatusKey } from "../dist/status.js";
import { agent, snapshot, KEY, TASK } from "./status-fixtures.mjs";

test("unfiltered, legacy and empty lists perform no task read", async () => {
  const connection = { call: async () => assert.fail("unexpected task read") };
  for (const task of [undefined, "T1", "0193a6f0-7c1e-4201-9b3c-4d5e6f708101"]) {
    assert.equal((await readTaskStatuses(connection, task, [KEY])).size, 0);
  }
  assert.equal((await readTaskStatuses(connection, TASK, [])).size, 0);
});

test("one task read serves every list page and joins only the exact generation", async () => {
  const calls = [];
  const connection = { call: async (type, body) => { calls.push({ type, body }); return snapshot(); } };
  const old = { ...KEY, runtime_epoch: 1 };
  const result = await readTaskStatuses(connection, TASK, [old, KEY]);
  assert.deepEqual(calls, [{ type: "task.get", body: { task_id: TASK } }]);
  assert.equal(result.size, 1);
  assert.equal(result.has(sessionStatusKey(old)), false);
  assert.equal(result.get(sessionStatusKey(KEY)).key.runtime_epoch, 2);
});

test("legacy or absent task snapshots produce honest coarse fallback", async () => {
  for (const code of ["E_UNKNOWN_TYPE", "E_NOT_FOUND"]) {
    const connection = { call: async () => { throw new KspRequestError("task.get", ksp.kspError(code, "unavailable")); } };
    assert.equal((await readTaskStatuses(connection, TASK, [KEY])).size, 0);
  }
  for (const response of [{ task: { task_id: TASK } }, snapshot([agent({ status_runtime: null })])]) {
    const connection = { call: async () => response };
    assert.equal((await readTaskStatuses(connection, TASK, [KEY])).size, 0);
  }
});

test("authorization, recovery and transport failures stay visible", async () => {
  for (const error of [new KspRequestError("task.get", ksp.kspError("E_AUTH", "denied")), new KspRequestError("task.get", ksp.kspError("E_NOT_READY", "recovering")), new TransportError("connection closed", new Error("closed"))]) {
    const connection = { call: async () => { throw error; } };
    await assert.rejects(readTaskStatuses(connection, TASK, [KEY]), (caught) => caught === error);
  }
});
