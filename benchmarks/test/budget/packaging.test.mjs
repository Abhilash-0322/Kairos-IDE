// Packaging adapter (KAI-117): size-breakdown and cold-start reports to result.v1 measurements.
import assert from "node:assert/strict";
import { test } from "node:test";
import { coldStartMeasurements, sizeMeasurements } from "../../budget/packaging.mjs";

test("installer size: one MiB sample per artifact", () => {
  const m = sizeMeasurements({ artifacts: { dmg: { file: "K.dmg", bytes: 104_857_600 }, updaterArchive: { file: "K.tar.gz", bytes: 52_428_800 } } });
  assert.deepEqual(
    m.map((x) => [x.name, x.labels.artifact, x.samples]),
    [
      ["installer-size", "dmg", [100]],
      ["installer-size", "updaterArchive", [50]],
    ],
  );
  assert.throws(() => sizeMeasurements({ artifacts: {} }), /no artifacts/);
});

test("cold start: the larger clock per run, first launch apart from later runs", () => {
  const run = (launch, spawn) => ({ launchToReadyToShowMs: launch, spawnToReadyToShowMs: spawn });
  const m = coldStartMeasurements({ runs: [run(2100, 2300), run(800, 700), run(900, 950)], uptimeSecondsAtFirstLaunch: 90 });
  assert.deepEqual(m[0].samples, [2300]);
  assert.equal(m[0].labels.launch, "first");
  assert.deepEqual(m[1].samples, [800, 950]);
  assert.throws(() => coldStartMeasurements({ runs: [run(1, 1), run(null, 2)] }), /no window_ready mark/);
});
