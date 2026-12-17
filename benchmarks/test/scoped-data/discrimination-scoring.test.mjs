// KAI-009 SC5, SC15 (M10-C3): baseline placers score exactly their expected
// values. Split from discrimination.test.mjs so the CPU-bound corpus runs
// execute in parallel processes under node --test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseFaults, isGate, neverPlacePlacer, rates, runCorpus, seededFaultPlacer, splits, world } from "./discrimination.shared.mjs";

for (const [name, items] of Object.entries(splits)) {
  test(`${name}: never-place scores 0% placement and 100% rejection`, async () => {
    const { results } = await runCorpus(neverPlacePlacer(), items, world);
    const r = rates(items, results);
    assert.equal(r.gateCorrect, 0);
    assert.equal(r.rejCorrect, r.rejN);
  });

  test(`${name}: 5% seeded faults score exactly their expected value`, async () => {
    const placer = seededFaultPlacer(items, 0.05);
    const { results } = await runCorpus(placer, items, world);
    const r = rates(items, results);
    const faultedGate = items.filter((i) => isGate(i) && placer.faults.has(i.id)).length;
    const faultedRej = items.filter((i) => !isGate(i) && placer.faults.has(i.id)).length;
    assert.ok(faultedGate > 0 && faultedRej > 0);
    assert.equal(r.gateCorrect, r.gateN - faultedGate);
    assert.equal(r.rejCorrect, r.rejN - faultedRej);
    // And exactly the faulted items are the wrong ones.
    items.forEach((item, i) => assert.equal(results[i].score.correct, !placer.faults.has(item.id), item.id));
    assert.equal(chooseFaults(items, 0.05).size, placer.faults.size, "fault choice is deterministic");
  });

  test(`${name}: every fact-contract item gets a receipt with its expected code (SC15)`, async () => {
    const { results } = await runCorpus(neverPlacePlacer(), items, world);
    items.forEach((item, i) => {
      if (item.source !== "explicit_place") return;
      assert.ok(results[i].receipt, item.id);
      assert.ok(item.expected.codes.includes(results[i].receipt.code), `${item.id}: ${results[i].receipt.code}`);
    });
  });
}
