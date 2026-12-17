// Shared setup for the discrimination test files. The corpus runs are
// CPU-bound, so the gate splits across files to let node --test run them in
// parallel processes; every runCorpus call still gets its own temp base (SC11).
import { loadWorld, worldContext } from "../../scoped-data/lib/corpus.mjs";
import { isUnder, runCorpus } from "../../scoped-data/lib/harness.mjs";
import {
  alterAuthoredPlacer, breakDedupPlacer, chooseFaults, neverPlacePlacer, oraclePlacer,
  seededFaultPlacer, wrongScopePlacer, wrongTargetAffects, wrongTargetPlacer,
} from "../../scoped-data/lib/placers.mjs";
import { buildMeasurements } from "../../scoped-data/lib/result.mjs";
import { isGate } from "../../scoped-data/lib/scoring.mjs";
import { loadManifest, loadSplit } from "../../scoped-data/run.mjs";

export const world = loadWorld();
export const manifest = loadManifest();
export const splits = { dev: loadSplit("dev", manifest), test: loadSplit("test", manifest) };

export {
  alterAuthoredPlacer,
  breakDedupPlacer,
  buildMeasurements,
  chooseFaults,
  isGate,
  isUnder,
  neverPlacePlacer,
  oraclePlacer,
  runCorpus,
  seededFaultPlacer,
  worldContext,
  wrongScopePlacer,
  wrongTargetAffects,
  wrongTargetPlacer,
};

export function rates(items, results) {
  const gate = items.map((it, i) => [it, results[i]]).filter(([it]) => isGate(it));
  const rej = items.map((it, i) => [it, results[i]]).filter(([it]) => !isGate(it));
  return {
    gateCorrect: gate.filter(([, r]) => r.score.correct).length,
    gateN: gate.length,
    rejCorrect: rej.filter(([, r]) => r.score.correct).length,
    rejN: rej.length,
  };
}
