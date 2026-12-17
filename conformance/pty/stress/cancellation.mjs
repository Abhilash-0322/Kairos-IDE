// ID: STR-C06
// G6, M2-C6, KAI-006 SC9 (timing): terminate with 1 s grace under flood; tree gone at p99 within 2 s; zero orphans.
// The p99 counts only inside mac_quiet_preflight.py (conformance/pty/TIMING.md). The orphan count always counts.
import { spawnChild, startHost } from "../lib/harness.mjs";
import { marked } from "../lib/proc.mjs";
import { percentile, verdict, writeResult } from "./common.mjs";

export async function run({ args }) {
  const count = args.includes("--n") ? Number(args[args.indexOf("--n") + 1]) : 300;
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const samples = [];
  const orphans = [];
  // Overruns per sample, so a slow sample can be checked against the reader's re-subscriptions.
  const overruns = [];
  try {
    for (let i = 0; i < count; i += 1) {
      // A production viewer is lossy and subscribes again after an overrun (M2 §8.2 F3); without
      // that, a flood that overruns the reader hides stream.exit, which ends the measurement.
      const kid = await spawnChild(c, "stubborn", ["2", "flood"], { resubscribe: true });
      await c.waitOutput(kid.key, "READY;", 10_000);
      // The root starts flooding right after READY; terminate only once the flood is visible.
      await c.until(() => kid.stream.bytes >= 1_048_576 || kid.stream.overruns.length > 0, 10_000, `child ${i} floods`);
      for (let k = 0; k < 100 && (await marked(kid.mark)).length < 3; k += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const started = performance.now();
      await c.request("pty.terminate", { ...kid.key, grace_ms: 1_000 });
      await c.waitExit(kid.key, 10_000, `terminate ${i}`);
      let left = await marked(kid.mark);
      while (left.length > 0 && performance.now() - started < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        left = await marked(kid.mark);
      }
      samples.push(performance.now() - started);
      overruns.push(kid.stream.overruns.length);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const late = await marked(kid.mark);
      if (late.length > 0) {
        orphans.push({ i, pids: late.map((row) => row.pid) });
      }
      c.streams.delete(`${kid.key.session_id}/1`);
      await c.request("session.release", kid.key);
    }
  } finally {
    await c.close();
    await host.stop();
  }
  const p99 = percentile(samples, 99);
  const pass = p99 <= 2_000 && orphans.length === 0 && c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G6",
    pass,
    primary: "terminate-to-tree-gone",
    measurements: [{ name: "terminate-to-tree-gone", unit: "ms", samples: samples.map((s) => Number(s.toFixed(2))), labels: { graceMs: "1000" } }],
    labels: { p50: percentile(samples, 50).toFixed(1), p99: p99.toFixed(1), orphans: JSON.stringify(orphans), overruns: JSON.stringify(overruns) },
  });
  return verdict("G6", pass, `p99 ${p99.toFixed(0)} ms (gate 2,000 ms), orphans ${orphans.length}, n = ${samples.length}`, file);
}
