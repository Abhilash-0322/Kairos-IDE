// Attach and tail (M3 section 9): KAI-007 SC9, SC10, SC15; M3-C9, C11, C16.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientBinding } from "@kairos/terminal-state";
import { attach, Ring } from "../../terminal/attach-driver.mjs";
import { captureState, compareStates, formatMismatches } from "../../terminal/comparator.mjs";
import { loadFixture } from "../../terminal/corpus.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "../../terminal/harness.mjs";

const encoder = new TextEncoder();

function rng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

async function snapshotAfter(events, cut, cols, rows) {
  const model = openModel(createHeadlessAdapter({ contentSerializer: "extended" }), cols, rows);
  for (const e of events.slice(0, cut)) await model.apply(e);
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  assert.equal(snapshot.ok, true);
  return { model, snapshot };
}

test("SC15: install rejects a view that differs from the snapshot's dimensions", async () => {
  const { model, snapshot } = await snapshotAfter([{ kind: "output", seq: 1, bytes: encoder.encode("abc"), replay: false }], 1, 30, 6);
  const term = referenceTerminal(30, 6);
  const binding = createClientBinding(term);
  await assert.rejects(binding.install(snapshot, { cols: 31, rows: 6 }), /E_DIM_MISMATCH/);
  const wrongSize = referenceTerminal(40, 6);
  await assert.rejects(createClientBinding(wrongSize).install(snapshot, { cols: 30, rows: 6 }), /E_DIM_MISMATCH/);
  const tampered = { meta: snapshot.meta, payload: Uint8Array.from(snapshot.payload, (b, i) => (i === 0 ? b ^ 1 : b)) };
  await assert.rejects(binding.install(tampered, { cols: 30, rows: 6 }), /E_HASH_MISMATCH/);
  await assert.rejects(binding.install({ meta: { ...snapshot.meta, format: 2 }, payload: snapshot.payload }, { cols: 30, rows: 6 }), /E_FORMAT/);
  model.close();
});

test("SC15: after install at N, any event but N+1 is rejected, never applied (200 seeded trials)", async () => {
  const { events } = loadFixture({ file: "vim-edit-session.json" });
  const next = rng(15);
  let trials = 0;
  for (let t = 0; t < 200; t++) {
    const cut = 1 + next(events.length - 2);
    const binding = createClientBinding(referenceTerminal(90, 28));
    // Install a tiny synthetic snapshot whose meta claims seq `cut`, at the fixture's start dims.
    const { model, snapshot } = await snapshotAfter([{ kind: "output", seq: 1, bytes: encoder.encode("x"), replay: false }], 1, 90, 28);
    model.close();
    await binding.install({ meta: { ...snapshot.meta, seq: cut }, payload: snapshot.payload }, { cols: 90, rows: 28 });
    const wrong = next(2) === 0 ? cut - next(cut) : cut + 2 + next(5);
    const outcome = binding.apply({ ...events[0], seq: wrong });
    assert.equal(outcome, wrong <= cut ? "duplicate" : "gap");
    assert.equal(binding.appliedSeq, cut, "nothing was applied");
    trials += 1;
  }
  assert.equal(trials, 200);
});

test("SC9: injected duplicates are dropped and injected gaps force a new snapshot; the result matches", async () => {
  const { fixture, events } = loadFixture({ file: "claude-code-session.json" });
  const next = rng(9);
  const model = openModel(createHeadlessAdapter({ contentSerializer: "extended" }), fixture.cols, fixture.rows);
  const term = referenceTerminal(fixture.cols, fixture.rows);
  const binding = createClientBinding(term);
  let installed = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  await binding.install(installed, { cols: installed.meta.cols, rows: installed.meta.rows });
  let duplicates = 0;
  let gaps = 0;
  let resnapshots = 0;
  for (let i = 0; i < events.length; i++) {
    await model.apply(events[i]);
    const roll = next(10);
    if (roll === 0 && i > 0) {
      duplicates += 1;
      assert.equal(binding.apply(events[next(i)]), "duplicate");
    }
    if (roll === 1 && i + 1 < events.length) {
      // Drop this event in transit; the next one arrives first.
      gaps += 1;
      await model.apply(events[i + 1]);
      assert.equal(binding.apply(events[i + 1]), "gap");
      assert.equal(binding.apply(events[i]), "gap", "a binding never parses across a gap");
      installed = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
      if (term.cols !== installed.meta.cols || term.rows !== installed.meta.rows) term.resize(installed.meta.cols, installed.meta.rows);
      await binding.install(installed, { cols: installed.meta.cols, rows: installed.meta.rows });
      resnapshots += 1;
      i += 1;
      continue;
    }
    assert.equal(binding.apply(events[i]), "applied");
  }
  await binding.drain();
  assert.ok(duplicates > 0 && gaps > 0, `injected ${duplicates} duplicates and ${gaps} gaps`);
  assert.equal(resnapshots, gaps);
  const mismatches = compareStates(captureState(model.engineTerminal, probe), captureState(term, probe), { tailAfterRestore: true });
  assert.deepEqual(mismatches, [], formatMismatches(mismatches));
  model.close();
});

test("SC9: an expired tail restarts from a newer snapshot", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 8);
  const ring = new Ring(5);
  let seq = 0;
  const emit = async (text) => {
    seq += 1;
    const event = { kind: "output", seq, bytes: encoder.encode(text), replay: false };
    await model.apply(event);
    ring.push(event);
  };
  for (let i = 0; i < 10; i++) await emit(`line ${i}\r\n`);
  const term = referenceTerminal(40, 8);
  const binding = createClientBinding(term);
  // The first snapshot ages out while it is in flight: 6 more events overrun the 5-event ring.
  const result = await attach({
    model,
    ring,
    binding,
    terminal: term,
    between: async (attempt) => {
      if (attempt === 0) for (let i = 0; i < 6; i++) await emit(`late ${i}\r\n`);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.log[0].error, "E_SEQ_EXPIRED");
  assert.ok(result.log[1].installed > result.log.find((l) => l.error).seq, "restarted from a newer snapshot");
  const mismatches = compareStates(captureState(model.engineTerminal, probe), captureState(term, probe), { tailAfterRestore: true });
  assert.deepEqual(mismatches, [], formatMismatches(mismatches));
  model.close();
});

test("SC9: a tail that keeps expiring ends in tail_expired, never a silent partial attach", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 8);
  const ring = new Ring(3);
  let seq = 0;
  const emit = async () => {
    seq += 1;
    const event = { kind: "output", seq, bytes: encoder.encode(`x${seq}\r\n`), replay: false };
    await model.apply(event);
    ring.push(event);
  };
  for (let i = 0; i < 5; i++) await emit();
  const term = referenceTerminal(40, 8);
  const result = await attach({
    model,
    ring,
    binding: createClientBinding(term),
    terminal: term,
    between: async () => {
      for (let i = 0; i < 5; i++) await emit();
    },
  });
  assert.deepEqual([result.ok, result.reason], [false, "tail_expired"]);
  assert.equal(result.log.length, 4, "the first try plus 3 restarts");
  model.close();
});

test("SC10: restore, then resize to other dimensions, matches an uninterrupted terminal given the same resize", async () => {
  const { fixture, events } = loadFixture({ file: "resize-reflow.json" });
  const next = rng(10);
  for (let t = 0; t < 12; t++) {
    const cut = 1 + next(events.length - 1);
    const [cols, rows] = [[25, 7], [60, 14], [44, 9], [80, 20]][t % 4];
    const { model, snapshot } = await snapshotAfter(events, cut, fixture.cols, fixture.rows);
    const term = referenceTerminal(snapshot.meta.cols, snapshot.meta.rows);
    const binding = createClientBinding(term);
    await binding.install(snapshot, { cols: snapshot.meta.cols, rows: snapshot.meta.rows });
    const tail = [...events.slice(cut), { kind: "resize", seq: events.length + 1, cols, rows }];
    for (const e of tail) assert.equal(binding.apply(e), "applied");
    await binding.drain();
    const reference = referenceTerminal(fixture.cols, fixture.rows);
    for (const e of [...events, tail.at(-1)]) {
      if (e.kind === "resize") {
        await writeAsync(reference, "");
        reference.resize(e.cols, e.rows);
      } else await writeAsync(reference, e.bytes);
    }
    const mismatches = compareStates(captureState(reference, probe), captureState(term, probe), { tailAfterRestore: true });
    assert.deepEqual(mismatches, [], `cut ${cut} into ${cols}x${rows}:\n${formatMismatches(mismatches)}`);
    model.close();
  }
});
