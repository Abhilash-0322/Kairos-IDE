import assert from "node:assert/strict";
import { test } from "node:test";
import { cv, parseArgs, percentile, runPlan } from "../../budget/lib/common.mjs";

test("percentile uses nearest rank", () => {
  const values = [5, 1, 4, 2, 3];
  assert.equal(percentile(values, 50), 3);
  assert.equal(percentile(values, 95), 5);
  assert.equal(percentile(values, 0), 1);
});

test("cv is sample stddev over mean", () => {
  assert.equal(cv([2, 2, 2]), 0);
  assert.ok(Math.abs(cv([1, 3]) - Math.SQRT2 / 2) < 1e-12);
});

test("runPlan covers every cell and run exactly once, in shuffled order", () => {
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const plan = runPlan(["a", "b", "c"], 5, random);
  assert.equal(plan.length, 15);
  assert.equal(new Set(plan.map(({ cell, run }) => `${cell}#${run}`)).size, 15);
  assert.notDeepEqual(
    plan.map(({ cell }) => cell),
    ["a", "a", "a", "a", "a", "b", "b", "b", "b", "b", "c", "c", "c", "c", "c"],
  );
});

test("parseArgs types values from defaults and rejects unknown flags", () => {
  assert.deepEqual(parseArgs(["--runs", "3", "--out", "x.json"], { runs: 5, out: "", fast: false }), {
    runs: 3,
    out: "x.json",
    fast: false,
  });
  assert.throws(() => parseArgs(["--nope", "1"], { runs: 5 }), /unknown flag/);
  assert.throws(() => parseArgs(["--runs", "x"], { runs: 5 }), /must be a number/);
});
