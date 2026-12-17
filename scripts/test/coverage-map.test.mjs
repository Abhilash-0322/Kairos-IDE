// The coverage-map report parser (KAI-046 check 5): the indentation-stacked table
// Node prints, and the uncovered-range expansion the error-branch listing stands on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { expandRanges, parseReport } from "../coverage-map.mjs";

const SAMPLE = `ℹ start of coverage report
ℹ --------------------------------------------------------------------------
ℹ file            | line % | branch % | funcs % | uncovered lines
ℹ --------------------------------------------------------------------------
ℹ dist            |        |          |         |
ℹ  artifacts.js   |  96.58 |    92.19 |  100.00 | 25-26 89-91
ℹ  status         |        |          |         |
ℹ   resolve.js    |  97.42 |    91.19 |  100.00 | 146-149
ℹ ../domain/dist/errors.js | 76.00 | 50.00 | 0.00 | 17-21 24
ℹ --------------------------------------------------------------------------
ℹ all files       |  66.19 |    94.84 |   56.25 |
ℹ --------------------------------------------------------------------------
ℹ end of coverage report`;

test("parseReport rebuilds paths from the indented table, including cross-package rows", () => {
  const { rows, totals } = parseReport(SAMPLE);
  assert.deepEqual(rows, [
    { path: "dist/artifacts.js", line: 96.58, branch: 92.19, funcs: 100, uncovered: "25-26 89-91" },
    { path: "dist/status/resolve.js", line: 97.42, branch: 91.19, funcs: 100, uncovered: "146-149" },
    { path: "../domain/dist/errors.js", line: 76, branch: 50, funcs: 0, uncovered: "17-21 24" },
  ]);
  assert.deepEqual(totals, { line: 66.19, branch: 94.84, funcs: 56.25 });
});

test("parseReport ignores output outside the report markers", () => {
  const { rows, totals } = parseReport(`noise | 1 | 2 | 3 | 4\n${SAMPLE}\ntrailer | 9 | 9 | 9 | 9`);
  assert.equal(rows.length, 3);
  assert.ok(totals !== null);
});

test("expandRanges expands single lines and ranges", () => {
  assert.deepEqual(expandRanges("25-26 89"), [25, 26, 89]);
  assert.deepEqual(expandRanges(""), []);
  assert.deepEqual(expandRanges("7"), [7]);
});
