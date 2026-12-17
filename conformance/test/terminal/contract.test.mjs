// TerminalStateAdapter contract (M3 section 3; KAI-007 R1, SC15; M3-C16, C22).
// The same suite runs against the headless adapter and an in-memory adapter
// with no engine, which shows the public API carries nothing engine-specific.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { after } from "node:test";
import { createWorkerPoolAdapter } from "@kairos/terminal-state";
import { createMemoryAdapter } from "../../terminal/memory-adapter.mjs";
import { createHeadlessAdapter, DEFAULT_PALETTE, referenceTerminal, writeAsync } from "../../terminal/harness.mjs";

const encoder = new TextEncoder();
const out = (seq, text, replay = false) => ({ kind: "output", seq, bytes: encoder.encode(text), replay });
const spec = (over = {}) => ({
  cols: 30,
  rows: 6,
  firstSeq: 5,
  fidelity: "declared",
  scrollbackLines: 100,
  palette: DEFAULT_PALETTE,
  key: { session_id: "s-1", runtime_epoch: 3 },
  ...over,
});
const screen = (term) => {
  const lines = [];
  for (let y = 0; y < term.rows; y++) lines.push(term.buffer.active.getLine(term.buffer.active.baseY + y).translateToString(true).trimEnd());
  return lines.join("\n");
};

// R6: the worker pool runs the same models off the caller's thread.
const pool = createWorkerPoolAdapter({ workers: 2 });
after(() => pool.terminate());

for (const [name, make] of [
  ["headless", () => createHeadlessAdapter()],
  ["in-memory", () => createMemoryAdapter()],
  ["worker-pool", () => pool],
]) {
  test(`${name}: selfTest passes and engine identity is reported`, () => {
    const adapter = make();
    assert.deepEqual(adapter.selfTest(), { ok: true, failed: [] });
    assert.ok(adapter.engine.name && adapter.engine.version && adapter.engine.adapterVersion);
  });

  test(`${name}: the first event must be firstSeq and each next one appliedSeq + 1`, async () => {
    const model = make().open(spec());
    await assert.rejects(model.apply(out(4, "x")), /E_SEQ_ORDER/);
    await assert.rejects(model.apply(out(6, "x")), /E_SEQ_ORDER/);
    await model.apply(out(5, "a"));
    await assert.rejects(model.apply(out(5, "a")), /E_SEQ_ORDER/, "a duplicate is rejected");
    await assert.rejects(model.apply(out(7, "c")), /E_SEQ_ORDER/, "a gap is rejected");
    await model.apply(out(6, "b"));
    assert.equal(model.status().appliedSeq, 6);
    model.close();
  });

  test(`${name}: status follows resizes, and the snapshot carries dims and seq at N`, async () => {
    const model = make().open(spec());
    await model.apply(out(5, "hello"));
    await model.apply({ kind: "resize", seq: 6, cols: 40, rows: 8 });
    await model.apply(out(7, "\r\nworld"));
    assert.deepEqual({ ...model.status(), fidelity: undefined, activeBuffer: undefined }, { appliedSeq: 7, cols: 40, rows: 8, fidelity: undefined, activeBuffer: undefined });
    const snapshot = await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 });
    assert.equal(snapshot.ok, true);
    const { meta, payload } = snapshot;
    assert.equal(meta.seq, 7);
    assert.deepEqual([meta.cols, meta.rows], [40, 8]);
    assert.deepEqual([meta.session_id, meta.runtime_epoch, meta.format, meta.fidelity], ["s-1", 3, 1, "declared"]);
    assert.equal(meta.bytes, payload.length);
    assert.equal(meta.sha256, createHash("sha256").update(payload).digest("hex"));
    assert.equal(meta.chunks, Math.max(1, Math.ceil(payload.length / 262_144)));
    model.close();
  });

  test(`${name}: a snapshot installs into a client and the tail continues it`, async () => {
    const model = make().open(spec());
    await model.apply(out(5, "first line\r\nsecond"));
    const snapshot = await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 });
    const client = referenceTerminal(snapshot.meta.cols, snapshot.meta.rows);
    await writeAsync(client, snapshot.payload);
    await writeAsync(client, " more\r\nthird");
    const reference = referenceTerminal(30, 6);
    await writeAsync(reference, "first line\r\nsecond more\r\nthird");
    assert.equal(screen(client), screen(reference));
    model.close();
  });

  test(`${name}: fidelity "gap" from the host is carried into the snapshot`, async () => {
    const model = make().open(spec({ fidelity: "gap" }));
    await model.apply(out(5, "x"));
    assert.equal(model.status().fidelity, "gap");
    assert.equal((await model.snapshot({ maxBytes: 1_000_000, waitMs: 0 })).meta.fidelity, "gap");
    model.close();
  });

  test(`${name}: DA1 is answered once live and never on replay`, async () => {
    const model = make().open(spec());
    const replies = [];
    model.onReply((bytes, afterSeq) => replies.push([new TextDecoder().decode(bytes), afterSeq]));
    await model.apply(out(5, "\x1b[c", true));
    await model.apply(out(6, "\x1b[c"));
    assert.equal(replies.length, 1);
    assert.equal(replies[0][1], 6);
    assert.match(replies[0][0].slice(1), /^\[\?[0-9;]+c$/);
    assert.equal(replies[0][0].charCodeAt(0), 0x1b);
    model.close();
  });

  test(`${name}: snapshot caps are enforced`, async () => {
    const model = make().open(spec());
    await assert.rejects(model.snapshot({ maxBytes: 8_388_609, waitMs: 0 }), /E_INVALID_ARGUMENT/);
    await assert.rejects(model.snapshot({ maxBytes: 1000, waitMs: 501 }), /E_INVALID_ARGUMENT/);
    model.close();
  });

  test(`${name}: a closed model rejects further calls`, async () => {
    const model = make().open(spec());
    model.close();
    await assert.rejects(model.apply(out(5, "x")), /E_CLOSED/);
    await assert.rejects(model.snapshot({ maxBytes: 1000, waitMs: 0 }), /E_CLOSED/);
  });
}
