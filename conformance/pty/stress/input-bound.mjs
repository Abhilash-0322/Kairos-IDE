// ID: STR-C21
// G13, M2-C21, KAI-006 R5: 64 MiB of input sent to a child that reads nothing; host RSS stays
// at or under 200 MiB, or the excess is refused with E_INPUT_WINDOW. Raw and canonical children.
import { LIMITS } from "../lib/client.mjs";
import { spawnChild, startHost } from "../lib/harness.mjs";
import { rssSampler, verdict, writeResult } from "./common.mjs";

const TOTAL = 64 * 1_048_576;

async function variant(c, host, mode) {
  const kid = await spawnChild(c, "read-nothing", mode === "raw" ? ["raw"] : []);
  await c.waitOutput(kid.key, "READY;");
  const sampler = rssSampler(host.pid, 250);
  const block = Buffer.alloc(LIMITS.max_output_chunk, 0x61);
  const from = c.events.length;
  let seq = 0;
  for (let sent = 0; sent < TOTAL; sent += block.length) {
    seq += 1;
    c.input(kid.key, seq, 1, block);
    if (seq % 64 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const samples = await sampler.stop();
  const acks = c.events.slice(from).filter((e) => e.type === "pty.input_ack" && e.body.session_id === kid.key.session_id);
  const refused = acks.filter((e) => e.body.error === "E_INPUT_WINDOW").length;
  const accepted = Math.max(0, ...acks.map((e) => e.body.through_input_seq));
  await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  await c.waitExit(kid.key, 10_000);
  return { mode, maxMiB: Math.max(...samples.map((s) => s.mib)), refused, acceptedFrames: accepted, samples: samples.map((s) => Number(s.mib.toFixed(2))) };
}

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  let results;
  try {
    results = [await variant(c, host, "raw"), await variant(c, host, "canonical")];
  } finally {
    await c.close();
    await host.stop();
  }
  const pass = results.every((r) => r.maxMiB <= 200) && c.auditErrors.length === 0;
  const file = writeResult({
    gate: "G13",
    pass,
    primary: "host-rss",
    measurements: results.map((r) => ({ name: "host-rss", unit: "MiB", samples: r.samples, labels: { child: r.mode } })),
    labels: { summary: JSON.stringify(results.map(({ samples: _samples, ...rest }) => rest)) },
  });
  return verdict("G13", pass, results.map((r) => `${r.mode}: max RSS ${r.maxMiB.toFixed(1)} MiB, ${r.refused} E_INPUT_WINDOW, ${r.acceptedFrames} frames accepted`).join("; "), file);
}
