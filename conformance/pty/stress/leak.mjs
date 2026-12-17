// ID: STR-C07
// G7, M2-C7, KAI-006 SC10: 1,000 spawn and terminate cycles; descriptors and threads at
// cycle 1,000 at or under cycle 100 plus 5%; zero zombies at every 100-cycle checkpoint.
import { spawnChild, startHost } from "../lib/harness.mjs";
import { descriptorCount, threadCount, zombiesOf } from "../lib/proc.mjs";
import { verdict, writeResult } from "./common.mjs";

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const checkpoints = [];
  try {
    for (let cycle = 1; cycle <= 1_000; cycle += 1) {
      const kid = await spawnChild(c, "sleep");
      await c.waitOutput(kid.key, "READY;", 10_000);
      await c.request("pty.terminate", { ...kid.key, grace_ms: 200 });
      await c.waitExit(kid.key, 10_000);
      c.streams.delete(`${kid.key.session_id}/1`);
      await c.request("session.release", kid.key);
      if (cycle % 100 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        checkpoints.push({
          cycle,
          descriptors: await descriptorCount(host.pid),
          threads: await threadCount(host.pid),
          zombies: (await zombiesOf(host.pid)).length,
        });
        console.log(`  cycle ${cycle}: ${JSON.stringify(checkpoints[checkpoints.length - 1])}`);
      }
    }
  } finally {
    await c.close();
    await host.stop();
  }
  const base = checkpoints[0];
  const last = checkpoints[checkpoints.length - 1];
  const pass =
    last.descriptors <= base.descriptors * 1.05 &&
    last.threads <= base.threads * 1.05 &&
    checkpoints.every((point) => point.zombies === 0) &&
    c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G7",
    pass,
    primary: "descriptors",
    measurements: [
      { name: "descriptors", unit: "count", samples: checkpoints.map((p) => p.descriptors), labels: { every: "100 cycles" } },
      { name: "threads", unit: "count", samples: checkpoints.map((p) => p.threads), labels: { every: "100 cycles" } },
      { name: "zombies", unit: "count", samples: checkpoints.map((p) => p.zombies), labels: { every: "100 cycles" } },
    ],
  });
  return verdict("G7", pass, `descriptors ${base.descriptors} -> ${last.descriptors}, threads ${base.threads} -> ${last.threads}, zombies max ${Math.max(...checkpoints.map((p) => p.zombies))}`, file);
}
