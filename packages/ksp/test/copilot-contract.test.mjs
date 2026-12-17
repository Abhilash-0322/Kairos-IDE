import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
const registry = new ksp.KspRegistry();
const fixture = (name) => JSON.parse(readFileSync(new URL(`../schema/ksp/v1/fixtures/valid/${name}.json`, import.meta.url), "utf8"));
const validate = (f) => assert.equal(registry.validateBody(f.type, f.direction, f.body), null);

test("Copilot settings accepts native provider selections; malformed choices still refuse", () => {
  const f = fixture("settings.update.request.1");
  f.body.changes = { "placement.provider": "copilot", "extraction.provider": "copilot", "qchat.provider": "copilot", "qchat.orchestrator.provider": "copilot", "permissions.copilot": "ask" };
  assert.doesNotThrow(() => validate(f));
  for (const key of ["placement.provider", "extraction.provider", "qchat.provider", "qchat.orchestrator.provider"]) {
    const bad = structuredClone(f); bad.body.changes[key] = "copilot-cloud";
    assert.throws(() => validate(bad));
  }
  for (const mode of ["auto", "invented"]) {
    f.body.changes["permissions.copilot"] = mode;
    assert.throws(() => validate(f));
  }
  for (const mode of ["ask", "bypass", null]) {
    f.body.changes["permissions.copilot"] = mode;
    assert.doesNotThrow(() => validate(f));
  }
});

test("Copilot schedule and QChat round-trip through the existing protocol", () => {
  const schedule = fixture("schedule.add.request.1");
  schedule.body.schedule.provider = "copilot";
  schedule.body.schedule.provider_options = { argv: [], role: "engineering", permissions: "ask" };
  assert.doesNotThrow(() => validate(schedule));
  const qchat = fixture("qchat.get.response.1");
  qchat.body.provider = "copilot";
  qchat.body.conversation.turn_provider = "copilot";
  assert.doesNotThrow(() => validate(qchat));
  qchat.body.conversation.turn_provider = "copilot-cloud";
  assert.throws(() => validate(qchat));
});
