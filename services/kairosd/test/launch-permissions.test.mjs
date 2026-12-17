// Agent permission modes at launch: provider_options.permissions picks one launch's mode; absent,
// the pipeline asks Settings (permissionDefault) for the provider's default; a relaunch replays the
// picked mode. A bad value is refused before anything starts. Settings keys permissions.<provider>
// accept only the provider's modes, and null clears back to "ask".
import assert from "node:assert/strict";
import { test } from "node:test";
import { genericAdapter } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { adapterBinding } from "../dist/launch/runtime.js";
import { permissionDefault, readCoreSettings, updateCoreSettings } from "../dist/core-agents/settings.js";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const ARGV = ["/bin/zsh", "-l"];

async function fixture(t, defaults) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-permissions-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const host = fakeHost();
  const seen = [];
  const recording = { ...genericAdapter, launchSpec: (req, m) => { seen.push(req.permissions); return genericAdapter.launchSpec(req, m); },
    resumeSpec: (req, m) => { seen.push(req.permissions); return genericAdapter.resumeSpec(req, m); } };
  const asked = [];
  const runtime = makePipeline(store, { host, providers: { generic: adapterBinding(recording) },
    ...(defaults === undefined ? {} : { permissionDefault: (provider) => { asked.push(provider); return defaults; } }) });
  return { store, host, seeded, seen, asked, ...runtime };
}

test("a launch's own mode wins; without one the provider's Settings default applies; with neither, ask", async (t) => {
  const f = await fixture(t, "auto");
  await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV, permissions: "bypass" } }), "desktop");
  await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV } }), "desktop");
  assert.deepEqual(f.seen, ["bypass", "auto"]);
  assert.deepEqual(f.asked, ["generic"], "Settings is read only when the launch names no mode");
  const g = await fixture(t);
  await g.pipeline.create(createBody(g.seeded, { provider_options: { argv: ARGV } }), "desktop");
  assert.deepEqual(g.seen, ["ask"]);
});

test("a relaunch keeps the mode picked at launch", async (t) => {
  const f = await fixture(t, "ask");
  const created = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV, permissions: "auto" } }), "desktop");
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } });
  f.host.running.clear();
  await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.deepEqual(f.seen, ["auto", "auto"]);
});

test("session.create refuses an unknown permission mode with E_INVALID_ARGUMENT and starts nothing", async (t) => {
  const f = await fixture(t, "ask");
  for (const bad of ["yolo", 1, null, "ASK"]) {
    const error = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV, permissions: bad } }), "desktop").then(() => null, (e) => e);
    assert.equal(error?.error?.code, "E_INVALID_ARGUMENT", String(bad));
    assert.equal(error.error.details?.field, "provider_options.permissions");
  }
  assert.equal(f.host.spawns.length, 0);
});

test("settings: permissions.<provider> keeps legacy values, null clears to ask, anything else is refused", (t) => {
  const files = scratch("kairos-permission-settings-"); t.after(files.cleanup);
  const support = files.dir;
  assert.equal(readCoreSettings(support)["permissions.kimi"], "ask", "the default is Always ask");
  updateCoreSettings(support, { "permissions.kimi": "bypass", "permissions.codex": "auto" });
  const s = readCoreSettings(support);
  assert.equal(permissionDefault(s, "kimi"), "bypass");
  assert.equal(permissionDefault(s, "codex"), "auto");
  assert.equal(permissionDefault(s, "claude"), "ask");
  assert.equal(permissionDefault(s, "generic"), "ask", "a provider without the setting asks");
  updateCoreSettings(support, { "permissions.kimi": null });
  assert.equal(readCoreSettings(support)["permissions.kimi"], "ask");
  assert.throws(() => updateCoreSettings(support, { "permissions.claude": "yolo" }), /permissions.claude must be one of ask, acceptEdits, plan, auto, dontAsk, bypass/);
});


test("Settings validates modes per provider and preserves existing wire values", (t) => {
  const files = scratch("kairos-provider-modes-"); t.after(files.cleanup);
  for (const mode of ["ask", "auto", "bypass", "acceptEdits", "plan", "dontAsk"]) {
    updateCoreSettings(files.dir, { "permissions.claude": mode });
    assert.equal(permissionDefault(readCoreSettings(files.dir), "claude"), mode);
  }
  for (const provider of ["codex", "kimi"]) {
    for (const mode of ["acceptEdits", "plan", "dontAsk"]) {
      assert.throws(() => updateCoreSettings(files.dir, { [`permissions.${provider}`]: mode }), /must be one of ask, auto, bypass/);
    }
  }
});

test("session.create rejects a different provider's permission mode before allocating or spawning", async (t) => {
  const f = await fixture(t);
  for (const provider of ["kimi", "codex"]) {
    const error = await f.pipeline.create(createBody(f.seeded, { provider, provider_options: { permissions: "acceptEdits" } }), "desktop").then(() => null, (e) => e);
    assert.equal(error?.error?.code, "E_INVALID_ARGUMENT");
    assert.equal(error.error.details?.field, "provider_options.permissions");
  }
  assert.equal(f.host.spawns.length, 0);
});
