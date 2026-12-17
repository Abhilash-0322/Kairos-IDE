// KAI-110 lane 2: the renderer's development-tools API sends each method's body with a fresh
// UUIDv7 command_id on mutations, and only types the desktop allowlist carries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import * as api from "../dist/renderer/api/development-tools.js";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const P = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101";

test("each wrapper sends its type and body; mutations mint a command_id", async () => {
  const sent = [];
  const bridge = { ksp: { call: async (type, body) => { sent.push([type, body]); return type === "development.steward_state" ? { running: true } : {}; } } };
  await api.guideline(bridge, "prd-guideline.md");
  await api.syncDevelopment(bridge, P);
  assert.equal(await api.stewardRunning(bridge, P), true);
  await api.loadContracts(bridge, P);
  await api.signContract(bridge, P, "engineering", "# C\n", true);
  await api.revokeContract(bridge, P, "orchestrator");
  await api.discardContractDraft(bridge, P, "engineering");
  await api.generateContracts(bridge, P);
  await api.buildProjectMap(bridge, P);
  const strip = ([type, body]) => { const { command_id, ...rest } = body; return [type, rest, command_id === undefined ? null : UUID_V7.test(command_id)]; };
  assert.deepEqual(sent.map(strip), [
    ["development.guideline", { name: "prd-guideline.md" }, null],
    ["development.sync", { project_id: P }, true],
    ["development.steward_state", { project_id: P }, null],
    ["development.contracts", { project_id: P }, null],
    ["development.contract_sign", { project_id: P, role: "engineering", text: "# C\n", from_draft: true }, true],
    ["development.contract_revoke", { project_id: P, role: "orchestrator" }, true],
    ["development.contract_discard_draft", { project_id: P, role: "engineering" }, true],
    ["development.contract_generate", { project_id: P }, true],
    ["development.map", { project_id: P }, true],
  ]);
  for (const [type] of sent) assert.ok(CALLABLE_TYPES.has(type), type);
});

test("the steward switch reads an absent key as on", () => {
  assert.equal(api.stewardEnabled({}), true);
  assert.equal(api.stewardEnabled(null), true);
  assert.equal(api.stewardEnabled({ "development.steward": false }), false);
});
