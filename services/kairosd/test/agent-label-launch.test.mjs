// KAI-091 lane 10 (review nit): session.create's agent label through the real launch
// pipeline (outline 1.7), not the identity suites' stand-in: the title and description land
// on the new agent, a replay of the same command_id answers the stored launch, and the same
// command_id with a different title is E_IDEMPOTENCY_CONFLICT with no second agent.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createBody, fakeHost, kspCode, makePipeline, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

let store;
const cleanups = [];
before(async () => { store = await openLaunchStore(); });
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

test("session.create stores the label, replays it, and refuses the same command_id with a different title", { timeout: 60_000 }, async () => {
  const s = scratch("kairos-launch-label-");
  cleanups.push(s.cleanup);
  const seeded = await seedRepo(store, makeRepo(s.dir));
  const { pipeline } = makePipeline(store, { host: fakeHost() });
  const body = createBody(seeded, { title: "Fix login", description: "Reproduces the expired-token redirect." });
  const first = await pipeline.create(body);
  const [row] = await store.all("SELECT title, description, revision FROM agents WHERE id = ?", first.agent_id);
  assert.deepEqual(row, { title: "Fix login", description: "Reproduces the expired-token redirect.", revision: 0 });
  const replay = await pipeline.create(structuredClone(body));
  assert.equal(replay.agent_id, first.agent_id);
  assert.equal(await kspCode(pipeline.create({ ...body, title: "Another title" })), "E_IDEMPOTENCY_CONFLICT");
  assert.equal((await store.all("SELECT * FROM agents WHERE task_id = ?", seeded.task_id)).length, 1, "no second agent");
  // A bad label is refused before anything is written.
  assert.equal(await kspCode(pipeline.create(createBody(seeded, { title: "x".repeat(81) }))), "E_INVALID_ARGUMENT");
  assert.equal((await store.all("SELECT * FROM agents WHERE task_id = ?", seeded.task_id)).length, 1);
});
