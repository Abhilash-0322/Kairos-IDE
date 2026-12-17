import assert from "node:assert/strict";
import { test } from "node:test";
import { launchLabels } from "../dist/agent-fields.js";
import { PERMISSION_HELP, PERMISSION_LABELS, PROVIDER_PERMISSION_MODES, isProviderPermissionMode } from "../dist/agent-permissions.js";

test("Antigravity labels read the model and effort from argv only, never the prompt", () => {
  assert.deepEqual(launchLabels("antigravity", { argv: ["--model", "gemini-4-neon", "--effort=high"], start_args: ["-i", "--model private"] }), { cli: "antigravity", model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(launchLabels("antigravity", { argv: [] }), { cli: "antigravity", model: null, effort: null });
});

test("Antigravity permissions are its own five modes, each with a label and help", () => {
  assert.deepEqual(PROVIDER_PERMISSION_MODES.antigravity, ["ask", "acceptEdits", "plan", "auto", "bypass"]);
  for (const mode of PROVIDER_PERMISSION_MODES.antigravity) assert.ok(PERMISSION_LABELS.antigravity[mode] && PERMISSION_HELP.antigravity[mode], mode);
  for (const mode of ["dontAsk", "invented", null]) assert.equal(isProviderPermissionMode("antigravity", mode), false);
});
