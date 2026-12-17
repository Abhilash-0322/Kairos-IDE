// ID: STR-C10
// G8, M2-C10, KAI-006 SC15: a lossless reader stalled past ring_high for 2 s, then resumed,
// receives a 64 MiB stream complete by checksum. Once with --model none, once with the model stalled.
import { createHash } from "node:crypto";
import { LIMITS } from "../lib/client.mjs";
import { DEFAULT_MODEL, payload, spawnChild, startHost } from "../lib/harness.mjs";
import { modelControl } from "../lib/model-control.mjs";
import { verdict, writeResult } from "./common.mjs";

const SIZE = 64 * 1_048_576;

async function variant(name) {
  const control = name === "model-stalled" ? await modelControl() : null;
  const host = await startHost({ model: control ? "process" : "none", modelControl: control?.path ?? null });
  const c = await host.connect();
  const notes = {};
  try {
    if (control) {
      await control.waitConnected();
    }
    const kid = await spawnChild(c, "stream", [SIZE, 21], { mode: "lossless", autoAck: false, model: control ? DEFAULT_MODEL : null });
    const paused = await c.waitEvent("flow.state", (b) => b.session_id === kid.key.session_id && b.reads_paused, 30_000, "reads paused at ring_high");
    notes.pausedAt = paused.body.unapplied_bytes;
    if (control) {
      await control.set({ stall: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const row = (await c.request("session.list", {})).sessions[0];
    notes.reads_paused = row.reads_paused;
    kid.stream.autoAck = true;
    c.ack(kid.key, kid.stream.lastSeq);
    if (control) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const stalled = (await c.request("session.list", {})).sessions[0];
      notes.modelHeld = stalled.reads_paused;
      await control.set({ stall: false });
    }
    await c.waitExit(kid.key, 120_000);
    const flows = c.events.filter((e) => e.type === "flow.state").map((e) => e.body.unapplied_bytes);
    const digest = createHash("sha256").update(kid.stream.output).digest("hex");
    const expected = createHash("sha256").update(Buffer.concat([payload(SIZE, 21), Buffer.from(":DONE")])).digest("hex");
    // With the model stalled, reads must pause again for the model after the reader resumes.
    notes.modelPaused = c.events.some((e) => e.type === "flow.state" && e.body.reads_paused && e.body.reason === "model");
    return {
      ok:
        digest === expected &&
        notes.reads_paused === true &&
        (control === null || notes.modelPaused) &&
        Math.max(...flows) <= LIMITS.ring_bytes &&
        c.auditErrors.length === 0 &&
        kid.stream.overruns.length === 0,
      maxUnapplied: Math.max(...flows),
      bytes: kid.stream.bytes,
      notes,
    };
  } finally {
    await c.close();
    await host.stop();
    control?.close();
  }
}

export async function run() {
  const results = { none: await variant("model-none"), stalled: await variant("model-stalled") };
  const pass = results.none.ok && results.stalled.ok;
  const file = writeResult({
    gate: "G8",
    pass,
    primary: "max-unapplied",
    measurements: [
      { name: "max-unapplied", unit: "bytes", samples: [results.none.maxUnapplied, results.stalled.maxUnapplied], labels: { order: "model-none,model-stalled" } },
      { name: "delivered", unit: "bytes", samples: [results.none.bytes, results.stalled.bytes] },
    ],
    labels: { modelNone: JSON.stringify(results.none), modelStalled: JSON.stringify(results.stalled) },
  });
  return verdict("G8", pass, `checksums ok ${results.none.ok}/${results.stalled.ok}; max unapplied ${results.none.maxUnapplied}, ${results.stalled.maxUnapplied} (ring_bytes ${LIMITS.ring_bytes})`, file);
}
