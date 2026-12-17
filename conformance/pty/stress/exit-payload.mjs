// ID: STR-C03
// G3, M2-C3, KAI-006 SC6: 1,000 short-lived children; every payload arrives complete before stream.exit.
import { payload, spawnChild, startHost } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

const SIZES = [0, 1, 4_095, 4_096, 65_536, 262_144, 1_048_576];
const COUNT = 1_000;
const CONCURRENCY = 8;

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const failures = [];
  const latencies = [];
  let next = 0;
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < COUNT) {
        const i = next++;
        const size = SIZES[i % SIZES.length];
        const started = performance.now();
        const kid = await spawnChild(c, "emit", [size, i + 1]);
        await c.waitExit(kid.key, 30_000, `child ${i} exits`);
        latencies.push(performance.now() - started);
        const expected = Buffer.concat([Buffer.from(`BEGIN${size}:`), payload(size, i + 1), Buffer.from(":END")]);
        if (!kid.stream.output.equals(expected) || kid.stream.overruns.length > 0) {
          failures.push({ i, size, got: kid.stream.bytes, overruns: kid.stream.overruns.length });
        }
        c.streams.delete(`${kid.key.session_id}/1`);
        await c.request("session.release", kid.key);
      }
    }));
  } finally {
    await c.close();
    await host.stop();
  }
  const pass = failures.length === 0 && c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G3",
    pass,
    primary: "spawn-to-exit",
    measurements: [{ name: "spawn-to-exit", unit: "ms", samples: latencies, labels: { children: String(COUNT) } }],
    labels: { complete: String(COUNT - failures.length), failures: JSON.stringify(failures.slice(0, 20)), audit: String(c.auditErrors.length) },
  });
  return verdict("G3", pass, `${COUNT - failures.length}/${COUNT} payloads complete before stream.exit`, file);
}
