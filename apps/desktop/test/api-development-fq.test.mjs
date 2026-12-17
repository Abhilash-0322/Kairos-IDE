// KAI-110 lane 5: the renderer's Import from Focus Queue wrappers send exactly the
// development-fq.schema.json bodies, through allowlisted types.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { FQ_IMPORT_REFUSAL_CODES, importFq, importFqBody, listFqProjects } from "../dist/renderer/api/development-fq.js";

const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101";
const COMMAND = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708102";

test("listFqProjects and importFq call the allowlisted types with schema-valid bodies", async () => {
  const calls = [];
  const bridge = { ksp: { call: async (type, body) => { calls.push({ type, body }); return { ok: type }; } } };
  assert.deepEqual(await listFqProjects(bridge), { ok: "development.fq_projects" });
  assert.deepEqual(await importFq(bridge, COMMAND, "kairos", { rehearse: true }), { ok: "development.import_fq" });
  assert.deepEqual(await importFq(bridge, COMMAND, "kairos", { projectId: PROJECT, skipRehearsal: "staged by hand" }), { ok: "development.import_fq" });
  assert.deepEqual(calls, [
    { type: "development.fq_projects", body: {} },
    { type: "development.import_fq", body: { command_id: COMMAND, fq_project_id: "kairos", rehearse: true } },
    { type: "development.import_fq", body: { command_id: COMMAND, fq_project_id: "kairos", project_id: PROJECT, skip_rehearsal: "staged by hand" } },
  ]);
  const registry = ksp.kspRegistry();
  for (const { type, body } of calls) {
    assert.equal(registry.validateBody(type, "request", body), null, `${type} body is schema-valid`);
    assert.ok(CALLABLE_TYPES.has(type), `${type} is callable from the renderer`);
  }
  assert.deepEqual(importFqBody(COMMAND, "kairos"), { command_id: COMMAND, fq_project_id: "kairos" });
  assert.deepEqual([...FQ_IMPORT_REFUSAL_CODES], ["process_off", "rehearsal_required", "malformed_file"]);
});
