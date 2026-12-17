// KAI-156 lane B: `kairos session create --provider ...` printed "PROBLEM receipt input_hash ...
// is not this request's ..." on a launch that succeeded. kairosd adds a usable repository_id to the
// body (daemon.ts withUsableRepository; a placed launch swaps placement for task_id) before the
// pipeline hashed it, so the receipt named a body the client never sent. The pipeline now takes the
// hash of the body as sent; a receipt stored under the extended body's hash (kairosd before the fix)
// still replays, so a CLI retry or a schedule re-drive across the upgrade is not a conflict.
// Real journal, real temp Git repository, generic adapter, controlled host port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { genericAdapter } from "@kairos/providers";
import { inputHash } from "@kairos/ksp/ksp";
import { adapterBinding } from "../dist/launch/runtime.js";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

async function fixture(t) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-request-hash-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const host = fakeHost();
  const runtime = makePipeline(store, { host, providers: { generic: adapterBinding(genericAdapter) } });
  return { store, host, seeded, ...runtime };
}

test("the receipt names the body the client sent, not the one kairosd extended with repository_id", async (t) => {
  const f = await fixture(t);
  const sent = createBody(f.seeded);
  const extended = { ...sent, repository_id: f.seeded.repository_id };
  assert.notEqual(inputHash(extended), inputHash(sent), "the old mismatch: kairosd hashed a body with a field the client never sent");
  const created = await f.pipeline.create(extended, "cli", inputHash(sent));
  assert.equal(created.receipt.input_hash, inputHash(sent));
  assert.equal(created.receipt.replayed, false);
  const again = await f.pipeline.create(extended, "cli", inputHash(sent));
  assert.equal(again.receipt.replayed, true);
  assert.equal(again.receipt.input_hash, inputHash(sent));
  assert.equal(again.session_id, created.session_id);
  assert.equal(f.host.spawns.length, 1, "the replay spawned nothing");
  const [row] = await f.store.all("SELECT input_hash FROM command_receipts WHERE command_id = ?", [sent.command_id]);
  assert.equal(row.input_hash, inputHash(sent), "the stored receipt holds the client's hash");
  assert.equal(await kspCode(f.pipeline.create({ ...extended, cols: 81 }, "cli", inputHash({ ...sent, cols: 81 }))), "E_IDEMPOTENCY_CONFLICT", "a different request under the same command_id still conflicts");
});

test("a receipt stored under the extended body's hash (before KAI-156) still replays", async (t) => {
  const f = await fixture(t);
  const sent = createBody(f.seeded);
  const extended = { ...sent, repository_id: f.seeded.repository_id };
  const old = await f.pipeline.create(extended, "cli"); // kairosd before the fix: no request hash.
  assert.equal(old.receipt.input_hash, inputHash(extended));
  const retried = await f.pipeline.create(extended, "cli", inputHash(sent));
  assert.equal(retried.receipt.replayed, true);
  assert.equal(retried.receipt.input_hash, inputHash(sent), "the answer names the request the client sent");
  assert.equal(retried.session_id, old.session_id);
  assert.equal(f.host.spawns.length, 1);
});
