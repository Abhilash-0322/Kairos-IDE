import assert from "node:assert/strict";
import { test } from "node:test";
import { launchLabels } from "../dist/agent-fields.js";
import { PERMISSION_LABELS, PERMISSION_HELP, PROVIDER_PERMISSION_MODES, isProviderPermissionMode } from "../dist/agent-permissions.js";

test("Copilot native labels are bounded, argv-only and last flag wins", () => {
  assert.deepEqual(launchLabels("copilot", { argv: ["--model=a", "--model", "auto", "--reasoning-effort=high"], start_args: ["-i", "--model private"] }), { cli: "copilot", model: "auto", effort: "high" });
  assert.deepEqual(launchLabels("copilot", { argv: ["--model", "bad\nlabel", "--reasoning-effort", "x".repeat(81)] }), { cli: "copilot", model: null, effort: null });
  assert.deepEqual(launchLabels("copilot", { argv: ["--", "--model", "ignored"] }), { cli: "copilot", model: null, effort: null });
});
test("Copilot permissions name configured defaults honestly and reject other native modes", () => {
  assert.deepEqual(PROVIDER_PERMISSION_MODES.copilot, ["ask", "bypass"]);
  assert.match(PERMISSION_LABELS.copilot.ask, /configured|default/i);
  assert.match(PERMISSION_HELP.copilot.ask, /resume|resum/i);
  assert.equal(PERMISSION_LABELS.copilot.auto, undefined);
  assert.equal(PERMISSION_HELP.copilot.auto, undefined);
  for (const mode of ["auto", "plan", "dontAsk", "acceptEdits", "invented", null]) assert.equal(isProviderPermissionMode("copilot", mode), false);
});
