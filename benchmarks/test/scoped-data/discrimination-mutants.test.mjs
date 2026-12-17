// KAI-009 SC6, SC11 (M10-C6, M6-C5): the harness fails placers that are wrong,
// on both frozen splits. Split from discrimination.test.mjs so the CPU-bound
// corpus runs execute in parallel processes under node --test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alterAuthoredPlacer,
  breakDedupPlacer,
  buildMeasurements,
  isGate,
  runCorpus,
  splits,
  world,
  worldContext,
  wrongScopePlacer,
  wrongTargetAffects,
  wrongTargetPlacer,
} from "./discrimination.shared.mjs";

for (const [name, items] of Object.entries(splits)) {
  test(`${name}: the wrong-scope mutant fails every gate item`, async () => {
    const { results } = await runCorpus(wrongScopePlacer(items), items, world);
    items.forEach((item, i) => isGate(item) && assert.equal(results[i].score.correct, false, item.id));
  });

  test(`${name}: the wrong-target mutant fails every affected item and only those`, async () => {
    const ctx = worldContext(world, "/x");
    const { results } = await runCorpus(wrongTargetPlacer(items), items, world);
    let affected = 0;
    items.forEach((item, i) => {
      if (!isGate(item)) return;
      const hit = wrongTargetAffects(item, ctx);
      if (hit) affected++;
      assert.equal(results[i].score.correct, !hit, item.id);
    });
    assert.ok(affected > 0);
  });

  test(`${name}: the break-dedup mutant fails every dedup item`, async () => {
    const { results } = await runCorpus(breakDedupPlacer(items), items, world);
    const dedup = items.map((it, i) => [it, results[i]]).filter(([it]) => it.expected.outcome === "duplicate");
    assert.ok(dedup.length > 0);
    for (const [item, r] of dedup) {
      assert.equal(r.score.correct, false, item.id);
      assert.equal(r.score.flags.dedupBroken, true, item.id);
    }
  });

  test(`${name}: the alter-authored mutant fails every placement into a file with authored content, and is counted`, async () => {
    const { results } = await runCorpus(alterAuthoredPlacer(items), items, world);
    let affected = 0;
    items.forEach((item, i) => {
      if (item.expected.outcome !== "place") return;
      const a = item.expected.accept[0];
      const seeded = (item.fixture?.files ?? []).some((f) => f.scope === a.scope && f.target_id === a.target_id && f.content);
      if (!seeded) return;
      affected++;
      assert.equal(results[i].score.correct, false, item.id);
      assert.equal(results[i].score.flags.disturbance, true, item.id);
    });
    assert.ok(affected > 0);
    assert.equal(buildMeasurements(items, results).find((m) => m.name === "authored.disturbances").samples[0], affected);
  });
}
