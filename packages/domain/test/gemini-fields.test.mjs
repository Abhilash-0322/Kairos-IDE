import assert from "node:assert/strict";
import { test } from "node:test";
import { launchLabels } from "../dist/agent-fields.js";
import { PERMISSION_LABELS, PERMISSION_HELP, PROVIDER_PERMISSION_MODES, isProviderPermissionMode } from "../dist/agent-permissions.js";

test("Gemini labels read the model from argv only, last flag wins, no effort", () => {
  assert.deepEqual(launchLabels("gemini", { argv: ["-m", "a", "--model=gemini-3-pro"], start_args: ["-i", "--model private"] }), { cli: "gemini", model: "gemini-3-pro", effort: null });
  assert.deepEqual(launchLabels("gemini", { argv: ["--", "-m", "ignored"] }), { cli: "gemini", model: null, effort: null });
});

test("Gemini permissions are its four --approval-mode values and nothing else", () => {
  assert.deepEqual(PROVIDER_PERMISSION_MODES.gemini, ["ask", "acceptEdits", "plan", "bypass"]);
  const flags = { ask: "default", acceptEdits: "auto_edit", plan: "plan", bypass: "yolo" };
  for (const [mode, flag] of Object.entries(flags)) {
    assert.ok(PERMISSION_LABELS.gemini[mode]);
    assert.ok(PERMISSION_HELP.gemini[mode].startsWith(`--approval-mode ${flag}:`));
  }
  for (const mode of ["auto", "dontAsk", "invented", null]) assert.equal(isProviderPermissionMode("gemini", mode), false);
});
