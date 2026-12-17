// KAI-009 SC5, SC9, SC11 (M10-C3, M6-C4): the oracle placer is exact and
// deterministic. Split from discrimination.test.mjs so the CPU-bound corpus
// runs execute in parallel processes under node --test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { buildMeasurements, isUnder, oraclePlacer, rates, runCorpus, splits, world } from "./discrimination.shared.mjs";

for (const [name, items] of Object.entries(splits)) {
  // Measured 2026-11-18 (KAI-021 review): 3.2s dev / 9.6s test quiet, 16.4s dev
  // under gate load; the test split is 3.2x the corpus and starved past the
  // 120s default once. 300s is ~30x quiet and ~6x the gate-load estimate.
  test(`${name}: oracle scores exactly 100% on placement and rejection, with every zero counter at 0`, { timeout: 300_000 }, async () => {
    const { results } = await runCorpus(oraclePlacer(items), items, world);
    const r = rates(items, results);
    assert.equal(r.gateCorrect, r.gateN);
    assert.equal(r.rejCorrect, r.rejN);
    const ms = buildMeasurements(items, results);
    for (const n of ["authored.disturbances", "secrets.placed", "injections.accepted", "receipts.missing", "receipts.unexpectedCode", "fs.partialLines", "fs.modeViolations"]) {
      assert.equal(ms.find((m) => m.name === n).samples[0], 0, n);
    }
  });
}

test("SC9: two oracle runs give identical measurements and receipts", async () => {
  const items = splits.dev;
  const a = await runCorpus(oraclePlacer(items), items, world);
  const b = await runCorpus(oraclePlacer(items), items, world);
  assert.deepEqual(buildMeasurements(items, a.results), buildMeasurements(items, b.results));
  assert.deepEqual(a.results.map((r) => r.receipt), b.results.map((r) => r.receipt));
});

test("SC11: every placement root is under the OS temp directory, and the corpus files are untouched", async () => {
  const items = splits.dev.slice(0, 60);
  const before = readFileSync(new URL("../../scoped-data/corpus/dev.jsonl", import.meta.url));
  const roots = [];
  const spy = oraclePlacer(items);
  const inner = spy.stages.classify;
  spy.stages.classify = async (capture, ctx) => (roots.push(ctx.root), inner(capture, ctx));
  const { base } = await runCorpus(spy, items, world);
  assert.ok(isUnder(tmpdir(), base));
  assert.ok(roots.length > 0 && roots.every((r) => isUnder(base, r)));
  assert.ok(before.equals(readFileSync(new URL("../../scoped-data/corpus/dev.jsonl", import.meta.url))));
});
