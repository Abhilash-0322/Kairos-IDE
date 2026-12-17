// M5-C8: migrations run only under the lock. Every traced migration starts after M1 step 1;
// a second host exits 20 without opening kairos.db in 20 of 20 tries. The storage host stands in
// for kairosd until M1 lands (KAI032-AP2); the real-kairosd trace re-runs at outline 1.11.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { openStorage } from "@kairos/storage";
import { forkHost, HANDLERS, runHost, tempSupport } from "./helpers.mjs";

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));

test("every traced migration starts after the singleton lock is held", async () => {
  const support = tempSupport();
  cleanups.push(support.cleanup);
  const run = await runHost({ supportDir: support.dir });
  assert.equal(run.code, 0, run.stderr);
  const names = run.lines.filter((l) => l.event === "trace").map((l) => l.name);
  const lockAt = names.indexOf("lock.acquired");
  assert.ok(lockAt === 0, names.join(","));
  const starts = names.flatMap((n, i) => (n === "migration.start" ? [i] : []));
  assert.ok(starts.length > 0);
  assert.ok(starts.every((i) => i > lockAt && i > names.indexOf("storage.open")));
});

test("a second host exits 20 without opening kairos.db, 20 of 20 tries", async () => {
  const support = tempSupport();
  cleanups.push(support.cleanup);
  const holder = forkHost({ supportDir: support.dir });
  const ready = await holder.ready;
  assert.equal(ready.event, "ready", holder.stderr());
  let refused = 0;
  try {
    for (let i = 0; i < 20; i += 1) {
      const run = await runHost({ supportDir: support.dir });
      assert.equal(run.code, 20, run.stderr);
      const names = run.lines.filter((l) => l.event === "trace").map((l) => l.name);
      assert.deepEqual(names, ["lock.busy"], "storage was never opened");
      refused += 1;
    }
  } finally {
    holder.child.kill("SIGKILL");
    await holder.exited;
  }
  assert.equal(refused, 20);
  // M1 section 3: the OS releases the lock with the process; the next start succeeds.
  const next = await runHost({ supportDir: support.dir });
  assert.equal(next.code, 0, next.stderr);
});

test("storage refuses to open without M1 step 1's lock", async () => {
  const support = tempSupport();
  cleanups.push(support.cleanup);
  await assert.rejects(openStorage({ supportDir: support.dir, appVersion: "test", handlerModules: [HANDLERS] }), (error) => {
    assert.equal(error.code, "S_ASSERT");
    assert.equal(error.details.assertion, "lock");
    return true;
  });
});
