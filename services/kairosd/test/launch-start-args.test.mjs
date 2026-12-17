// KAI-099 review finding I1: `provider_options.start_args` (the first prompt) ride the fresh launch
// only. Before this fix the renderer put the prompt in `argv`, and `session.resume` reran the
// recorded provider_options, so a resumed agent was sent its old prompt again as a new turn.
// Real journal, real temp Git repository, generic adapter, controlled host port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { genericAdapter } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { adapterBinding } from "../dist/launch/runtime.js";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const ARGV = ["/bin/zsh", "-lc", 'exec claude "$@"', "claude", "--model", "opus", "--effort", "high"];
const PROMPT = "Fix the login redirect";

async function fixture(t) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-start-args-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const host = fakeHost();
  const runtime = makePipeline(store, { host, providers: { generic: adapterBinding(genericAdapter) } });
  return { store, host, seeded, ...runtime };
}

const lose = async (f, created, epoch) => {
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: epoch, trigger: { kind: "host_lost" } });
  f.host.running.clear();
};

test("session.create spawns start_args last; session.resume and a second resume spawn argv alone", async (t) => {
  const f = await fixture(t);
  const created = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV, start_args: [PROMPT] } }), "desktop");
  assert.deepEqual(f.host.spawns[0].argv, [...ARGV, PROMPT], "the first launch ends with the prompt, so $@ carries flags then prompt");
  await lose(f, created, 1);
  await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.deepEqual(f.host.spawns[1].argv, ARGV, "a relaunch reruns argv without the old prompt");
  const [op] = await f.store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.resume'");
  assert.equal(JSON.parse(op.recovery_payload).provider_options.start_args, undefined, "the resume payload never stores start_args");
  await lose(f, created, 2);
  await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.deepEqual(f.host.spawns[2].argv, ARGV, "a resume of a resume stays prompt-free");
});

test("session.create refuses malformed start_args with E_INVALID_ARGUMENT and starts nothing", async (t) => {
  const f = await fixture(t);
  for (const bad of ["one string", [1], ["a\0b"], ["x".repeat(65_537)]]) {
    const error = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ARGV, start_args: bad } }), "desktop").then(() => null, (e) => e);
    assert.equal(error?.error?.code, "E_INVALID_ARGUMENT", JSON.stringify(bad).slice(0, 30));
    assert.equal(error.error.details?.field, "provider_options.start_args");
  }
  assert.equal(f.host.spawns.length, 0);
  assert.equal((await f.store.all("SELECT * FROM operations")).length, 0);
});
