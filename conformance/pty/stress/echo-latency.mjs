// ID: STR-C05
// G5, M2-C5, KAI-006 SC8 (timing): 29 sessions flooding; focused input-to-echo p95 at or under 15 ms, n = 1,000.
// Counts only inside mac_quiet_preflight.py (conformance/pty/TIMING.md).
import { randomBytes } from "node:crypto";
import { spawnChild, startHost } from "../lib/harness.mjs";
import { percentile, verdict, writeResult } from "./common.mjs";

const FLOODS = 29;
const ECHOES = 1_000;

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const samples = [];
  try {
    const floods = [];
    for (let i = 0; i < FLOODS; i += 1) {
      floods.push(await spawnChild(c, "flood"));
    }
    const drain = setInterval(() => {
      for (const kid of floods) {
        kid.stream.chunks.length = 0;
        kid.stream.events.length = 0;
      }
    }, 200);
    const echo = await spawnChild(c, "echo", [], { priority: "focused" });
    await c.waitOutput(echo.key, "READY;");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    for (let i = 1; i <= ECHOES; i += 1) {
      const token = randomBytes(4).toString("hex");
      const before = echo.stream.events.length;
      const started = performance.now();
      c.input(echo.key, i, 1, token);
      await c.until(() => echo.stream.events.slice(before).some((e) => e.kind === "output" && e.payload.includes(token)) || echo.stream.text.endsWith(token), 5_000, `echo ${i}`);
      const event = echo.stream.events.slice(before).find((e) => e.kind === "output" && e.payload.includes(token));
      samples.push((event?.at ?? performance.now()) - started);
      echo.stream.chunks.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    clearInterval(drain);
  } finally {
    await c.close();
    await host.stop();
  }
  const p95 = percentile(samples, 95);
  const pass = p95 <= 15 && c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G5",
    pass,
    primary: "input-to-echo",
    measurements: [{ name: "input-to-echo", unit: "ms", samples: samples.map((s) => Number(s.toFixed(3))), labels: { floods: String(FLOODS), boundary: "host" } }],
    labels: { p50: percentile(samples, 50).toFixed(3), p95: p95.toFixed(3), p99: percentile(samples, 99).toFixed(3) },
  });
  return verdict("G5", pass, `p95 ${p95.toFixed(2)} ms (gate 15 ms), n = ${samples.length}`, file);
}
