// KAI-007 SC11 / M3-C12: saturation loses nothing. A producer floods a
// simulated host ring faster than the model parses. Reads pause at ring_high
// and resume at ring_low (M2 sections 4.4 and 8.2, rules F1 and F2); the model
// pointer advances only when apply() resolves (the write callback). After the
// drain, the model must equal a reference fed the same bytes.
// Heavy: run through `pnpm run heavy`. Usage: node conformance/terminal/saturation.mjs [--mib 32] [--out file.json]
import { writeFileSync } from "node:fs";
import { captureState, compareStates, formatMismatches } from "./comparator.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "./harness.mjs";
import { loadFixture } from "./corpus.mjs";

const args = process.argv.slice(2);
const value = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const totalBytes = Number(value("--mib", "32")) * 1024 * 1024;
const out = value("--out", null);

const RING_BYTES = 2_097_152;
const RING_HIGH = 1_572_864;
const RING_LOW = 524_288;
const CHUNK = 65_536;
const PER_EVENT = 48;

// Source material: real agent and TUI output, repeated with a counter so no chunk repeats exactly.
const sources = ["claude-code-session.json", "codex-session.json", "vim-edit-session.json", "htop-monitor.json"].map((file) =>
  Buffer.concat(loadFixture({ file }).events.filter((e) => e.kind === "output").map((e) => Buffer.from(e.bytes))),
);
let n = 0;
function nextChunk() {
  const parts = [];
  let size = 0;
  while (size < CHUNK) {
    const src = sources[n % sources.length];
    const marker = Buffer.from(`\x1b[0m\r\n# flood ${n}\r\n`);
    parts.push(marker, src);
    size += marker.length + src.length;
    n += 1;
  }
  return new Uint8Array(Buffer.concat(parts).subarray(0, CHUNK));
}

const model = openModel(createHeadlessAdapter({ contentSerializer: "extended" }), 120, 40);
const reference = referenceTerminal(120, 40);
const ring = [];
let unapplied = 0;
let maxUnapplied = 0;
let paused = false;
let pauses = 0;
let seq = 0;
let produced = 0;
let applied = 0;
let readsWhilePaused = 0;
const referenceChunks = [];

// The model consumer: applies ring events in order, one at a time, and frees them on resolve.
let consumerDone;
const consumer = new Promise((resolve) => {
  consumerDone = resolve;
});
let producing = true;
async function consume() {
  for (;;) {
    const event = ring.shift();
    if (!event) {
      if (!producing) return consumerDone();
      await new Promise((r) => setImmediate(r));
      continue;
    }
    await model.apply(event);
    applied += event.bytes.length;
    unapplied -= event.bytes.length + PER_EVENT;
    if (paused && unapplied <= RING_LOW) paused = false;
  }
}
void consume();

// The producer: a PTY that always has data; it reads only while not paused.
const started = performance.now();
while (produced < totalBytes) {
  if (paused) {
    await new Promise((r) => setImmediate(r));
    continue;
  }
  const bytes = nextChunk();
  seq += 1;
  ring.push({ kind: "output", seq, bytes, replay: false });
  referenceChunks.push(bytes);
  produced += bytes.length;
  unapplied += bytes.length + PER_EVENT;
  maxUnapplied = Math.max(maxUnapplied, unapplied);
  if (unapplied >= RING_HIGH && !paused) {
    paused = true;
    pauses += 1;
  }
  if (paused && unapplied > RING_BYTES) readsWhilePaused += 1;
}
producing = false;
await consumer;
const elapsed = performance.now() - started;

for (const chunk of referenceChunks) await writeAsync(reference, chunk);
const mismatches = compareStates(captureState(reference, probe), captureState(model.engineTerminal, probe));
const result = {
  criterion: "KAI-007 SC11 / M3-C12",
  flood_bytes: produced,
  events: seq,
  applied_bytes: applied,
  pauses,
  max_unapplied_bytes: maxUnapplied,
  ring_bytes: RING_BYTES,
  ring_high: RING_HIGH,
  ring_low: RING_LOW,
  never_exceeded_ring: maxUnapplied <= RING_BYTES && readsWhilePaused === 0,
  model_matches_reference: mismatches.length === 0,
  mismatches: mismatches.length,
  elapsed_ms: Math.round(elapsed),
  ok: mismatches.length === 0 && applied === produced && pauses > 0 && maxUnapplied <= RING_BYTES,
};
console.log(JSON.stringify(result, null, 2));
if (mismatches.length) console.log(formatMismatches(mismatches));
if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
model.close();
process.exitCode = result.ok ? 0 : 1;
