// ID: STR-C12
// G11, M2-C12, KAI-010 SC2: a stalled lossy reader never stalls the agent. The child writes
// 64 KiB every 100 ms; its largest write gap stays under 1 s; every loss produces stream.overrun.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shortDir, spawnChild, startHost } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const file = join(shortDir("ksv"), "beat.json");
  let report;
  let overruns;
  try {
    const kid = await spawnChild(c, "heartbeat", [65_536, 100, file]);
    await c.until(() => existsSync(file), 5_000, "heartbeat started");
    c.socket.pause();
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    c.socket.resume();
    await c.until(() => kid.stream.overruns.length > 0, 10_000, "stream.overrun after the stall");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    report = JSON.parse(readFileSync(file, "utf8"));
    overruns = kid.stream.overruns.length;
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  } finally {
    await c.close();
    await host.stop();
  }
  const pass = report.maxGapMs < 1_000 && overruns >= 1 && c.auditErrors.length === 0;
  const out = writeResult({
    gate: "G11",
    pass,
    primary: "max-write-gap",
    measurements: [{ name: "max-write-gap", unit: "ms", samples: [report.maxGapMs] }, { name: "beats", unit: "count", samples: [report.beats] }],
    labels: { overruns: String(overruns), audit: JSON.stringify(c.auditErrors.slice(0, 5)) },
  });
  return verdict("G11", pass, `child max write gap ${report.maxGapMs.toFixed(0)} ms over ${report.beats} beats; overruns ${overruns}; silent skips ${c.auditErrors.length}`, out);
}
