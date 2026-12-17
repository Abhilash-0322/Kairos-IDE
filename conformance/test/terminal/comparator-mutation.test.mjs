// KAI-007 SC2 / M3-C2: the comparator can fail. Each single mutation of a
// restored terminal must produce a failure naming exactly that location.
// It runs first in the terminal suite; the same cases run in real
// @xterm/xterm through conformance/terminal/tauri/run.mjs mutation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MUTATIONS, runMutation } from "../../terminal/cases.mjs";
import { formatMismatches } from "../../terminal/comparator.mjs";

test("baseline: an unmutated restore matches", async () => {
  const mismatches = await runMutation(null);
  assert.deepEqual(mismatches, [], formatMismatches(mismatches));
});

for (const mutation of MUTATIONS) {
  test(`mutating ${mutation.name} fails and names ${mutation.expect.join(", ")}`, async () => {
    const mismatches = await runMutation(mutation);
    assert.deepEqual(mismatches.map((m) => m.path).sort(), [...mutation.expect].sort(), `mismatches were:\n${formatMismatches(mismatches)}`);
  });
}
