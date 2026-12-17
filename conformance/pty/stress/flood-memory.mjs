// ID: STR-C04
// G4, M2-C4, KAI-006 SC7: 30 sessions flooding 10 minutes; host footprint RSS (the host plus its session
// keepers, proc.mjs hostFootprint) at or under 200 MiB, final-5-minute growth under 1%.
import { DEFAULT_MODEL, spawnChild, startHost } from "../lib/harness.mjs";
import { modelControl } from "../lib/model-control.mjs";
import { footprintSampler, median, verdict, writeResult } from "./common.mjs";

const SESSIONS = 30;
const CAP_MIB = 200;

export async function run({ args }) {
  const minutes = args.includes("--minutes") ? Number(args[args.indexOf("--minutes") + 1]) : 10;
  const control = await modelControl();
  const host = await startHost({ model: "process", modelControl: control.path });
  const c = await host.connect();
  const sampler = footprintSampler(host.pid, 1_000);
  let delivered = 0;
  let memoryLines = [];
  try {
    const kids = [];
    for (let i = 0; i < SESSIONS; i += 1) {
      kids.push(await spawnChild(c, "flood", [], { model: DEFAULT_MODEL }));
    }
    // Discard received bytes so the driver's own memory stays flat.
    const timer = setInterval(() => {
      for (const kid of kids) {
        delivered += kid.stream.bytes;
        kid.stream.chunks.length = 0;
        kid.stream.events.length = 0;
        kid.stream.bytes = 0;
      }
    }, 500);
    await new Promise((resolve) => setTimeout(resolve, minutes * 60_000));
    clearInterval(timer);
    for (const kid of kids) {
      await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
    }
  } finally {
    await sampler.stop();
    memoryLines = host.log().split("\n").filter((line) => line.includes('"event":"memory"'));
    await c.close();
    await host.stop();
    control.close();
  }
  const samples = sampler.samples;
  const max = Math.max(...samples.map((s) => s.mib));
  const half = (minutes * 60) / 2;
  const atHalf = samples.filter((s) => s.t <= half).slice(-10).map((s) => s.mib);
  const atEnd = samples.slice(-10).map((s) => s.mib);
  const growth = (median(atEnd) - median(atHalf)) / median(atHalf);
  const peak = samples.find((s) => s.mib === max) ?? null;
  const round = (x) => Number(x.toFixed(2));
  const pass = max <= CAP_MIB && growth < 0.01 && c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G4",
    pass,
    primary: "host-footprint-rss",
    measurements: [
      { name: "host-footprint-rss", unit: "MiB", samples: samples.map((s) => round(s.mib)), labels: { intervalMs: "1000", sessions: String(SESSIONS), counts: "host plus session keepers" } },
      { name: "host-rss", unit: "MiB", samples: samples.map((s) => round(s.hostMiB)), labels: { intervalMs: "1000", counts: "host process only" } },
      { name: "keeper-rss", unit: "MiB", samples: samples.map((s) => round(s.keeperMiB)), labels: { intervalMs: "1000", counts: "all session keepers" } },
      { name: "keeper-count", unit: "count", samples: samples.map((s) => s.keepers) },
      { name: "delivered", unit: "bytes", samples: [delivered] },
    ],
    labels: { maxMiB: max.toFixed(1), finalHalfGrowth: growth.toFixed(5), minutes: String(minutes), model: "fake-model apply", peakBreakdown: JSON.stringify(peak?.members ?? []), hostMemoryLog: JSON.stringify(memoryLines.slice(-25).map((line) => JSON.parse(line))) },
  });
  return verdict("G4", pass, `max footprint RSS ${max.toFixed(1)} MiB (cap ${CAP_MIB}; host ${peak ? peak.hostMiB.toFixed(1) : "?"} + ${peak?.keepers ?? 0} keepers ${peak ? peak.keeperMiB.toFixed(1) : "?"}), final-half growth ${(growth * 100).toFixed(3)}%`, file);
}
