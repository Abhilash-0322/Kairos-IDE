// SC3: the M5-C10 and C11 harness runs and emits a schema-valid result.v1 whose numbers are
// labeled "not evidence: busy machine". It asserts no threshold: thresholds are judged only on a
// quiet-window run (conformance/pty/TIMING.md), scheduled for Monday night.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateResult } from "../../../benchmarks/result-schema/validate.mjs";

const HARNESS = fileURLToPath(new URL("../bench/timing.mjs", import.meta.url));

test("timing harness --quick emits a schema-valid result labeled not evidence", () => {
  const run = spawnSync(process.execPath, [HARNESS, "--quick"], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(validateResult(result), { valid: true, errors: [] });
  assert.equal(result.suite, "storage-timing");
  assert.equal(result.labels.evidence, "not evidence: busy machine");
  assert.deepEqual(
    result.measurements.map((m) => m.name),
    ["commit.worker.fullfsync_on", "commit.core.fullfsync_on", "commit.core.fullfsync_off", "loop.delay", "reader.query", "queue_full.reject"],
  );
  for (const m of result.measurements) {
    assert.equal(m.labels.evidence, "not evidence: busy machine", m.name);
    assert.ok(m.samples.length > 0 && m.samples.every((s) => Number.isFinite(s) && s >= 0), m.name);
  }
});
