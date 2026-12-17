// KAI-156 lane B: receipted() hashes the body the client sent (`raw`). A library write used to hash
// the body with the project_id kairosd resolved, so the CLI saw a receipt for another request.
// `legacyRaw` is that old body: a receipt stored under its hash still replays after the upgrade.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inputHash } from "@kairos/ksp/ksp";
import { uuidv7 } from "@kairos/storage";
import { receipted } from "../dist/ksp/receipted.js";

function fakeStorage() {
  const receipts = new Map();
  let commands = 0;
  return {
    receipts,
    get commands() { return commands; },
    async query(name, { command_id }) { assert.equal(name, "receipt.get"); return receipts.get(command_id) ?? null; },
    async command(_handler, args, meta) {
      commands += 1;
      receipts.set(meta.command_id, { command_type: meta.command_type, input_hash: meta.input_hash, result_json: JSON.stringify({ wrote: args }), committed_at: Date.now() });
      return { result: { wrote: args }, replayed: false };
    },
  };
}

const call = (storage, raw, legacyRaw) => receipted(storage, { type: "library.link", handler: "library.add_link", raw, ...(legacyRaw ? { legacyRaw } : {}), fields: ["project_id", "task_id", "target", "label"], role: "cli", codes: {} });

test("the receipt hashes the body as sent; an old receipt under the extended body still replays; other bodies conflict", async () => {
  const storage = fakeStorage();
  const sent = { command_id: uuidv7(), task_id: "t1", target: "https://example.com", label: "Spec" };
  const extended = { ...sent, project_id: "p1" };
  const first = await call(storage, sent, extended);
  assert.equal(first.receipt.input_hash, inputHash(sent));
  assert.equal((await call(storage, sent, extended)).receipt.replayed, true);
  assert.equal(storage.commands, 1);

  const before = { command_id: uuidv7(), task_id: "t1", target: "https://example.com/old", label: "Old" };
  await call(storage, { ...before, project_id: "p1" }); // kairosd before KAI-156 hashed the extended body.
  const retried = await call(storage, before, { ...before, project_id: "p1" });
  assert.equal(retried.receipt.replayed, true);
  assert.equal(retried.receipt.input_hash, inputHash(before));
  assert.equal(storage.commands, 2);

  await assert.rejects(call(storage, { ...sent, label: "Other" }, { ...extended, label: "Other" }), (e) => e.error?.code === "E_IDEMPOTENCY_CONFLICT");
});
