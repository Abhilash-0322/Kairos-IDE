// KAI-110 lane 1: the renderer's development.get / development.mutate wrappers send exactly the
// development.schema.json bodies, and the refusal codes match the domain's error codes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEVELOPMENT_ERROR_CODES } from "@kairos/domain/development";
import { ksp } from "@kairos/ksp";
import {
  DEVELOPMENT_REFUSAL_CODES,
  DEVELOPMENT_UPDATED_EVENT,
  developmentMutateBody,
  getDevelopment,
  mutateDevelopment,
} from "../dist/renderer/api/development.js";

const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101";
const COMMAND = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708102";

test("getDevelopment and mutateDevelopment call the allowlisted types with schema-valid bodies", async () => {
  const calls = [];
  const bridge = { ksp: { call: async (type, body) => { calls.push({ type, body }); return { ok: type }; } } };
  assert.deepEqual(await getDevelopment(bridge, PROJECT), { ok: "development.get" });
  const op = { kind: "set_step_status", step: "concept", status: "accepted", note: "Read it." };
  assert.deepEqual(await mutateDevelopment(bridge, COMMAND, PROJECT, op), { ok: "development.mutate" });
  assert.deepEqual(calls, [
    { type: "development.get", body: { project_id: PROJECT } },
    { type: "development.mutate", body: { command_id: COMMAND, project_id: PROJECT, op } },
  ]);
  const registry = ksp.kspRegistry();
  for (const { type, body } of calls) assert.equal(registry.validateBody(type, "request", body), null, `${type} body is schema-valid`);
  assert.deepEqual(developmentMutateBody(COMMAND, PROJECT, { kind: "unlink", task_key: "KAI-1" }).op, { kind: "unlink", task_key: "KAI-1" });
});

test("refusal codes and the update event name match the domain and the daemon", () => {
  assert.deepEqual([...DEVELOPMENT_REFUSAL_CODES], [...DEVELOPMENT_ERROR_CODES]);
  assert.equal(DEVELOPMENT_UPDATED_EVENT, "development.updated");
});
