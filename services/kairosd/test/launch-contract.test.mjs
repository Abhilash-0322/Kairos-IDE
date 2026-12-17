// Storage workers load handler modules by name. A duplicate silently replaces an earlier contract.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { effectiveLaunchEntry } from "../dist/launch/pipeline.js";
import { handlers, queries } from "../dist/launch/module.js";
import { loadManifest, statusPolicyFor } from "@kairos/providers";

test("launch handler registration preserves every domain read and command contract", async () => {
  const domain = await import(DOMAIN_HANDLER_MODULE);
  assert.deepEqual(Object.keys(queries).filter((name) => name in domain.queries), [], "launch reads cannot overwrite domain queries such as session.get");
  assert.deepEqual(Object.keys(handlers).filter((name) => name in domain.handlers), []);
});

test("effective policy gates disabled hooks while retaining the raw observation normalization map", () => {
  const entry = loadManifest().find((e) => e.provider === "codex");
  const original = structuredClone(entry);
  for (const hooks of ["off", "gated", "none"]) {
    const effective = effectiveLaunchEntry(entry, { provider: "codex", version: "0.165.0", hooks, hook_problems: [] });
    assert.equal(statusPolicyFor(effective).sources.hook.enabled, false);
    assert.deepEqual(effective.status_sources.find((s) => s.kind === "hook").maps_to_runtime_states, entry.status_sources.find((s) => s.kind === "hook").maps_to_runtime_states);
    assert.deepEqual(entry, original, "per-launch policy does not mutate the shipped manifest");
  }
  assert.equal(statusPolicyFor(effectiveLaunchEntry(entry, { provider: "codex", version: "0.165.0", hooks: "enabled", hook_problems: [] })).sources.hook.enabled, true);
});
