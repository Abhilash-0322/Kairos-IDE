// The pending runtime-token-hashes migration (M5 section 4.2, outline 1.7). It runs after every
// shipped migration, numbered next, exactly as KAI-021 will number it at merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openIdentityStore, seed } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./launch-helpers.mjs";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

test("runtime-token-hashes: both columns, set together, lowercase SHA-256 hex, unique while set", async (t) => {
  const migrations = migrationsWithPending();
  t.after(migrations.cleanup);
  const store = await openIdentityStore({ migrationsDir: migrations.dir });
  t.after(() => store.close());
  const { tasks } = await seed(store, { tasks: 1 });
  const one = await store.run("session.create", { task_id: tasks[0].task_id, agent_id: null, provider: "generic" });
  const two = await store.run("session.create", { task_id: tasks[0].task_id, agent_id: null, provider: "generic" });
  const set = (id, hook, report) => store.sql("UPDATE sessions SET hook_token_hash = ?, report_token_hash = ? WHERE id = ?", hook, report, id);

  await set(one.session_id, HASH_A, HASH_B);
  const [row] = await store.all("SELECT hook_token_hash, report_token_hash FROM sessions WHERE id = ?", one.session_id);
  assert.deepEqual(row, { hook_token_hash: HASH_A, report_token_hash: HASH_B });

  const refusals = [
    ["only one set", () => set(two.session_id, "c".repeat(64), null)],
    ["uppercase", () => set(two.session_id, "C".repeat(64), "d".repeat(64))],
    ["short", () => set(two.session_id, "c".repeat(63), "d".repeat(64))],
    ["non-hex", () => set(two.session_id, "g".repeat(64), "d".repeat(64))],
    ["duplicate hook hash", () => set(two.session_id, HASH_A, "d".repeat(64))],
    ["duplicate report hash", () => set(two.session_id, "c".repeat(64), HASH_B)],
  ];
  for (const [name, attempt] of refusals) {
    await assert.rejects(attempt(), { code: "S_CONSTRAINT" }, name);
  }
  // Nulled together, the hashes free their values for another runtime.
  await set(one.session_id, null, null);
  await set(two.session_id, HASH_A, HASH_B);
  const indexes = await store.all("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'sessions' AND name LIKE '%token_hash' ORDER BY name");
  assert.deepEqual(indexes.map((r) => r.name), ["sessions_hook_token_hash", "sessions_report_token_hash"]);
});
