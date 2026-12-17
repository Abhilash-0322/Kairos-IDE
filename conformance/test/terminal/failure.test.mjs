// No silent fallback and every cap enforced: KAI-007 SC14, R7; M3-C15, C19, C20.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadFixture } from "../../terminal/corpus.mjs";
import { captureState, compareStates, formatMismatches } from "../../terminal/comparator.mjs";
import { createHeadlessAdapter, DEFAULT_PALETTE, openModel, probe, referenceTerminal, testing, writeAsync } from "../../terminal/harness.mjs";

const encoder = new TextEncoder();
const out = (seq, text) => ({ kind: "output", seq, bytes: encoder.encode(text), replay: false });

test("over_cap: a viewport larger than maxBytes is refused, not truncated", async () => {
  const model = openModel(createHeadlessAdapter(), 80, 24);
  await model.apply(out(1, "x".repeat(80 * 24)));
  const result = await model.snapshot({ maxBytes: 500, waitMs: 0 });
  assert.deepEqual(result, { ok: false, status: "unfaithful", reason: "over_cap", retryable: false });
  model.close();
});

test("parser_carry_over_cap: an unterminated string longer than carry_max_bytes is refused, then recovers", async () => {
  const model = openModel(createHeadlessAdapter(), 80, 24);
  await model.apply(out(1, `\x1b]52;c;${"A".repeat(70_000)}`));
  const refused = await model.snapshot({ maxBytes: 8_388_608, waitMs: 20 });
  assert.deepEqual(refused, { ok: false, status: "unfaithful", reason: "parser_carry_over_cap", retryable: true });
  await model.apply(out(2, "\x07done"));
  const later = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  assert.equal(later.ok, true);
  assert.equal(later.meta.carry_bytes, 0);
  model.close();
});

test("synchronized output: a snapshot waits for the block to end within waitMs", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 6);
  await model.apply(out(1, "\x1b[?2026hhalf"));
  const pending = model.snapshot({ maxBytes: 8_388_608, waitMs: 400 });
  await model.apply(out(2, " frame\x1b[?2026l"));
  const snapshot = await pending;
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.meta.seq, 2, "captured after the block closed");
  assert.equal(snapshot.meta.sync_active, false);
  model.close();
});

test("synchronized output: on timeout the snapshot captures anyway and says sync_active", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 6);
  await model.apply(out(1, "\x1b[?2026hstuck"));
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 30 });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.meta.sync_active, true);
  const restored = referenceTerminal(40, 6);
  await writeAsync(restored, snapshot.payload);
  assert.equal(restored.modes.synchronizedOutputMode, true, "the client holds paint until the tail ends the block");
  model.close();
});

test("M3-C19: a renamed private field fails selfTest and every snapshot returns probe_failed", async () => {
  // A shim of the engine whose mouse service field was renamed upstream.
  const drifted = (options) => {
    const term = testing.defaultTerminalFactory(options);
    const core = term._core;
    Object.defineProperty(core, "coreMouseService", { value: undefined, configurable: true });
    Object.defineProperty(core, "mouseServiceRenamed", { value: {}, configurable: true });
    return term;
  };
  const adapter = createHeadlessAdapter({ terminalFactory: drifted });
  const self = adapter.selfTest();
  assert.equal(self.ok, false);
  assert.ok(self.failed.some((f) => f.includes("coreMouseService")), self.failed.join("; "));
  const model = adapter.open({ cols: 20, rows: 5, firstSeq: 1, fidelity: "declared", scrollbackLines: 10, palette: DEFAULT_PALETTE });
  await model.apply(out(1, "x"));
  assert.deepEqual(await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 }), { ok: false, status: "unfaithful", reason: "probe_failed", retryable: false });
  model.close();
});

test("engine_error: an engine that throws during capture yields unfaithful, not a partial payload", async () => {
  const breaking = (options) => {
    const term = testing.defaultTerminalFactory(options);
    if (options.cols === 33) {
      Object.defineProperty(term, "modes", { get: () => { throw new Error("engine fault"); } });
    }
    return term;
  };
  const model = createHeadlessAdapter({ terminalFactory: breaking }).open({ cols: 33, rows: 5, firstSeq: 1, fidelity: "declared", scrollbackLines: 10, palette: DEFAULT_PALETTE });
  await model.apply(out(1, "x"));
  assert.deepEqual(await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 }), { ok: false, status: "unfaithful", reason: "engine_error", retryable: false });
  model.close();
});

test("R7: open rejects scrollback over 2,000 lines and a bad firstSeq", () => {
  const adapter = createHeadlessAdapter();
  const base = { cols: 20, rows: 5, firstSeq: 1, fidelity: "declared", scrollbackLines: 10, palette: DEFAULT_PALETTE };
  assert.throws(() => adapter.open({ ...base, scrollbackLines: 2001 }), /E_INVALID_ARGUMENT/);
  assert.throws(() => adapter.open({ ...base, firstSeq: 0 }), /E_INVALID_ARGUMENT/);
  assert.throws(() => adapter.open({ ...base, palette: { ...DEFAULT_PALETTE, ansi: [] } }), /palette/);
});

test("M3-C15: the snapshot is rebuilt from the model, never from received bytes", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 6);
  await model.apply(out(1, "SECRET-OLD-TEXT\r\nmore\x1b[2J\x1b[3J\x1b[Hfresh"));
  const snapshot = await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 });
  const text = new TextDecoder().decode(snapshot.payload);
  assert.equal(text.includes("SECRET-OLD-TEXT"), false, "cleared text must not survive in the snapshot");
  assert.ok(text.includes("fresh"));
  model.close();
});

test("M3-C15: code search finds no raw byte ring or replay buffer in the adapter", () => {
  const src = fileURLToPath(new URL("../../../packages/terminal-state/src/", import.meta.url));
  const banned = /\bring\b|ringBuffer|rawBytes|byteHistory|replayBuffer|_history\b|events\.push|_received/i;
  for (const file of readdirSync(src)) {
    const text = readFileSync(join(src, file), "utf8");
    const hit = text.split("\n").find((line) => banned.test(line) && !line.trim().startsWith("//") && !line.trim().startsWith("*"));
    assert.equal(hit, undefined, `${file}: ${hit}`);
  }
});

test("M3-C20: the truecolour worst case stays within 8 MiB, states dropped rows, and keeps the viewport", async () => {
  const { fixture, events } = loadFixture({ file: "truecolor-grid-200x2000.json" });
  const model = openModel(createHeadlessAdapter(), fixture.cols, fixture.rows);
  for (const e of events) await model.apply(e);
  for (const maxBytes of [8_388_608, 1_000_000]) {
    const snapshot = await model.snapshot({ maxBytes, waitMs: 0 });
    assert.equal(snapshot.ok, true);
    assert.ok(snapshot.payload.length <= maxBytes, `${snapshot.payload.length} <= ${maxBytes}`);
    const dropped = snapshot.meta.scrollback_dropped_rows;
    assert.equal(snapshot.meta.approximations.includes("scrollback_dropped"), dropped > 0);
    assert.equal(snapshot.meta.scrollback_rows + dropped, model.engineTerminal.buffer.normal.length - fixture.rows);
    const restored = referenceTerminal(fixture.cols, fixture.rows);
    await writeAsync(restored, snapshot.payload);
    const keepRows = snapshot.meta.scrollback_rows + fixture.rows;
    const mismatches = compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe), { keepRows });
    assert.deepEqual(mismatches, [], formatMismatches(mismatches));
  }
  const small = await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 });
  assert.ok(small.meta.scrollback_dropped_rows > 0, "a 1 MB cap must drop rows");
  model.close();
});
