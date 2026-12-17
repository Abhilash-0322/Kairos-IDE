// R2 evaluator (KAI-117, m11-reports sections 7.2 and 7.4): dispositions,
// regression, instability, and exit codes on seeded results.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main } from "../../budget/evaluate.mjs";
import { budgetStatus, evaluateAll, loadBudgets, statistic } from "../../budget/lib/evaluate-lib.mjs";
import { validateResult } from "../../result-schema/validate.mjs";

const SAMPLE = JSON.parse(readFileSync(new URL("../../result-schema/samples/consumer-v1.json", import.meta.url), "utf8"));
const budgets = loadBudgets();
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), "kai117-eval-"));
  roots.push(root);
  return root;
}

let serial = 0;
function result({ suite, day, model = "Mac16,8", labels = {}, measurements, variance = { method: "none", sampleCount: 1, value: null } }) {
  serial += 1;
  return {
    ...structuredClone(SAMPLE),
    suite,
    commit: serial.toString(16).padStart(40, "0"),
    recordedAt: `2026-12-${String(day).padStart(2, "0")}T01:00:00.000Z`,
    hardware: { ...SAMPLE.hardware, model },
    variance,
    measurements,
    labels,
  };
}

function seed(root, r, name = `${r.recordedAt.slice(0, 10)}-local-${r.commit.slice(-7)}.json`) {
  const dir = join(root, r.suite);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(r));
  return join(dir, name);
}

/** budget-idle-cpu result: five runs of five intervals at the given per-run means. */
function idle(day, runMeans, sessions = "1") {
  return result({
    suite: "budget-idle-cpu",
    day,
    labels: { disposition: "proxy-lower-bound", sessions },
    variance: { method: "cv", sampleCount: runMeans.length, value: 0 },
    measurements: runMeans.map((m, i) => ({ name: "cpu-percent-one-core", unit: "percent", samples: [m, m, m, m, m], labels: { component: "kairos", sessions, run: String(i + 1) } })),
  });
}

/** latency result at one session count; `disposition` is the harness's proxy label. */
function latency(day, samples, { sessions = "1", disposition, name = "input_to_echo" } = {}) {
  return result({
    suite: "latency",
    day,
    labels: { sessions },
    measurements: [{ name, unit: "ms", samples, labels: { sessions, ...(disposition ? { disposition } : {}) } }],
  });
}

const ramp = (n, scale) => Array.from({ length: n }, (_, i) => (i + 1) * scale);
const quiet = () => {};
const record = (evaluation, id) => evaluation.records.find((r) => r.checkId === id);
const run = (root, extra = []) => main(["--results", root, ...extra], { log: quiet, base: SAMPLE });

test("nearest-rank percentiles come from raw samples", () => {
  assert.equal(statistic("p95", ramp(20, 1)), 19);
  assert.equal(statistic("p95", ramp(100, 1)), 95);
  assert.equal(statistic("median", [5, 1, 4, 2, 3]), 3);
  assert.equal(statistic("percentTrue", [1, 1, 0, 1]), 75);
});

test("no results: every check unmeasured, exit 0", () => {
  const root = freshRoot();
  const evaluation = evaluateAll({ budgets, root });
  assert.ok(evaluation.records.every((r) => r.disposition === "unmeasured"));
  assert.equal(evaluation.exitCode, 0);
  assert.equal(run(root), 0);
});

test("a seeded regression exits 1", () => {
  const root = freshRoot();
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  seed(root, idle(2, [2, 2, 2, 2, 2])); // still under the 3% budget, but twice the previous median
  const evaluation = evaluateAll({ budgets, root });
  const r = record(evaluation, "idle-cpu-1");
  assert.equal(r.disposition, "regression");
  assert.equal(r.regression.prevValue, 1);
  assert.equal(r.regression.nextValue, 2);
  assert.equal(evaluation.exitCode, 1);
  assert.equal(run(root), 1);
});

test("a change inside max(10%, 2 x CV) is not a regression", () => {
  const root = freshRoot();
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  seed(root, idle(2, [1.09, 1.09, 1.09, 1.09, 1.09]));
  assert.equal(record(evaluateAll({ budgets, root }), "idle-cpu-1").disposition, "proxy");
});

test("a seeded budget miss over 2x exits 0 with disposition tuning", () => {
  const root = freshRoot();
  seed(root, latency(1, ramp(100, 1.5))); // p95 = 142.5 ms against < 50 ms
  const evaluation = evaluateAll({ budgets, root });
  const r = record(evaluation, "focused-input-1");
  assert.equal(r.value, 142.5);
  assert.equal(r.disposition, "tuning");
  assert.equal(evaluation.exitCode, 0);
  assert.equal(run(root), 0);
});

test("over budget within 2x is band; under is met", () => {
  const root = freshRoot();
  seed(root, latency(1, ramp(100, 0.8))); // p95 76 ms against < 50 ms
  seed(root, latency(1, ramp(100, 3), { name: "event_to_display" })); // p95 285 ms against < 300 ms
  const evaluation = evaluateAll({ budgets, root });
  assert.equal(record(evaluation, "focused-input-1").disposition, "band");
  assert.equal(record(evaluation, "attention-status-1").disposition, "met");
  assert.equal(record(evaluation, "focused-input-10").disposition, "unmeasured");
});

test("a proxy is never met, even under budget", () => {
  const root = freshRoot();
  seed(root, latency(1, ramp(100, 0.1), { disposition: "proxy" })); // p95 9.5 ms
  const r = record(evaluateAll({ budgets, root }), "focused-input-1");
  assert.equal(r.disposition, "proxy");
  assert.equal(r.budgetStatus, "met");
  assert.match(r.note, /never satisfies/);
});

test("a proxy over 2x budget stays proxy and is flagged", () => {
  const root = freshRoot();
  seed(root, idle(1, [7, 7, 7, 7, 7]));
  const r = record(evaluateAll({ budgets, root }), "idle-cpu-1");
  assert.equal(r.disposition, "proxy");
  assert.equal(r.budgetStatus, "tuning");
  assert.match(r.note, /red flag/);
});

test("an unstable result cannot regress a row", () => {
  const root = freshRoot();
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  seed(root, idle(2, [2, 4, 3, 5, 2])); // CV of run medians far over 0.10
  const evaluation = evaluateAll({ budgets, root });
  const r = record(evaluation, "idle-cpu-1");
  assert.notEqual(r.disposition, "regression");
  assert.ok(r.newestUnstable, "the unstable result is named");
  assert.equal(r.value, 1, "the evidence is the newest stable result");
  assert.equal(evaluation.exitCode, 0);
});

test("an unstable result cannot clear a regression either", () => {
  const root = freshRoot();
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  seed(root, idle(2, [2, 2, 2, 2, 2]));
  seed(root, idle(3, [1, 1.5, 0.8, 1.2, 0.6])); // unstable and back to 1
  assert.equal(record(evaluateAll({ budgets, root }), "idle-cpu-1").disposition, "regression");
});

test("without known runs, the harness's own variance over 0.10 marks a result unstable", () => {
  const root = freshRoot();
  seed(root, latency(1, ramp(100, 0.4)));
  const noisy = latency(2, ramp(100, 0.45));
  noisy.variance = { method: "cv", sampleCount: 10, value: 0.25 };
  seed(root, noisy);
  const r = record(evaluateAll({ budgets, root }), "focused-input-1");
  assert.ok(r.newestUnstable);
  assert.equal(r.value, 38, "the evidence is the older stable result");
});

test("batch-labelled samples give a CV from raw batch medians, not the file's worst metric", () => {
  const root = freshRoot();
  const steady = latency(1, Array(100).fill(20));
  steady.measurements[0].labels.batches = "10";
  steady.variance = { method: "cv", sampleCount: 10, value: 0.5 }; // another metric's spread
  seed(root, steady);
  const r = record(evaluateAll({ budgets, root }), "focused-input-1");
  assert.equal(r.evidence.cv, 0);
  assert.equal(r.disposition, "met");
  const swinging = latency(2, Array.from({ length: 100 }, (_, i) => (Math.floor(i / 10) % 2 ? 10 : 30)));
  swinging.measurements[0].labels.batches = "10";
  seed(root, swinging);
  assert.ok(record(evaluateAll({ budgets, root }), "focused-input-1").newestUnstable);
});

test("only unstable results leave a row unmeasured", () => {
  const root = freshRoot();
  seed(root, idle(1, [1, 3, 2, 4, 1]));
  const r = record(evaluateAll({ budgets, root }), "idle-cpu-1");
  assert.equal(r.disposition, "unmeasured");
  assert.match(r.note, /unstable/);
});

test("results from other hardware are ignored", () => {
  const root = freshRoot();
  seed(root, { ...latency(1, ramp(100, 0.1)), hardware: { ...SAMPLE.hardware, model: "Mac15,3" } });
  assert.equal(record(evaluateAll({ budgets, root }), "focused-input-1").disposition, "unmeasured");
});

test("a proxy is not compared with a full measurement for regression", () => {
  const root = freshRoot();
  seed(root, latency(1, ramp(100, 0.1), { disposition: "proxy" }));
  seed(root, latency(2, ramp(100, 0.4))); // full product, 4x the proxy, still under budget
  assert.equal(record(evaluateAll({ budgets, root }), "focused-input-1").disposition, "met");
});

test("an invalid matching result exits 1", () => {
  const root = freshRoot();
  const bad = latency(1, ramp(10, 1));
  delete bad.commit;
  seed(root, bad, "2026-12-01-local-broken.json");
  const evaluation = evaluateAll({ budgets, root });
  assert.equal(record(evaluation, "focused-input-1").disposition, "invalid");
  assert.equal(evaluation.exitCode, 1);
  assert.equal(run(root), 1);
});

test("preflight reports beside results are not results", () => {
  const root = freshRoot();
  mkdirSync(join(root, "latency"), { recursive: true });
  writeFileSync(join(root, "latency", "preflight-night.json"), JSON.stringify({ exit_code: 0 }));
  assert.equal(evaluateAll({ budgets, root }).exitCode, 0);
});

function gate(day, gateId, pass, commit) {
  const r = result({ suite: "pty-conformance", day, labels: { gate: gateId, cell: "rust/darwin", result: pass ? "pass" : "fail" }, measurements: [{ name: "x", unit: "count", samples: [1] }] });
  if (commit) r.commit = commit;
  return r;
}

test("correctness rows: pass is met, pass then fail is a regression", () => {
  const root = freshRoot();
  const commit = "a".repeat(40);
  for (let i = 0; i < 3; i += 1) seed(root, gate(1, "G8", true, commit), `g8-old-${i}.json`);
  let evaluation = evaluateAll({ budgets, root });
  assert.equal(record(evaluation, "output-flood-g8").disposition, "met");
  assert.deepEqual(record(evaluation, "output-flood-g8").evidence.samples, [1, 1, 1]);
  seed(root, gate(2, "G8", true, "b".repeat(40)), "g8-new-1.json");
  seed(root, gate(2, "G8", false, "b".repeat(40)), "g8-new-2.json");
  evaluation = evaluateAll({ budgets, root });
  assert.equal(record(evaluation, "output-flood-g8").disposition, "regression");
  assert.equal(evaluation.exitCode, 1);
});

test("a correctness row that never passed is a tuning item, not a regression", () => {
  const root = freshRoot();
  seed(root, gate(1, "G6", false), "g6.json");
  const evaluation = evaluateAll({ budgets, root });
  assert.equal(record(evaluation, "output-flood-g6").disposition, "tuning");
  assert.equal(evaluation.exitCode, 0);
});

test("accuracy reads >= 97% as an error budget of 3%, band at 6%", () => {
  const check = budgets.rows.find((r) => r.id === "scoped-data").checks.find((c) => c.id === "scoped-data-accuracy");
  assert.equal(budgetStatus(99, check), "met");
  assert.equal(budgetStatus(97, check), "met");
  assert.equal(budgetStatus(95, check), "band");
  assert.equal(budgetStatus(90, check), "tuning");
});

test("scoped data compares only results on the same corpus", () => {
  const root = freshRoot();
  const placement = (day, correct, digest) =>
    result({
      suite: "scoped-data",
      day,
      labels: { placerId: "placement-v1", split: "test", corpusDigest: digest, xTokens: "800" },
      measurements: [
        { name: "placement.correct", unit: "bool", samples: [...Array(correct).fill(1), ...Array(100 - correct).fill(0)] },
        { name: "placement.correct", unit: "bool", samples: [0], labels: { scope: "user" } },
      ],
    });
  seed(root, placement(1, 99, "sha256:a"));
  seed(root, placement(2, 80, "sha256:b"));
  let r = record(evaluateAll({ budgets, root }), "scoped-data-accuracy");
  assert.equal(r.value, 80, "scope-labelled measurements are excluded");
  assert.equal(r.disposition, "tuning");
  seed(root, placement(3, 60, "sha256:b"));
  r = record(evaluateAll({ budgets, root }), "scoped-data-accuracy");
  assert.equal(r.disposition, "regression");
});

test("--out writes a schema-valid budget-suite result with one measurement per measured check", () => {
  const root = freshRoot();
  const source = seed(root, latency(1, ramp(100, 1.5)));
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  const out = join(root, "out", "budget-suite.json");
  assert.equal(run(root, ["--out", out]), 0);
  const written = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(validateResult(written).errors, []);
  assert.equal(written.suite, "budget-suite");
  assert.deepEqual(written.measurements.map((m) => m.name).sort(), ["focused-input-1", "idle-cpu-1"]);
  const m = written.measurements.find((x) => x.name === "focused-input-1");
  assert.equal(m.samples.length, 100);
  assert.equal(m.labels.disposition, "tuning");
  assert.equal(m.labels.row, "focused-input");
  assert.equal(m.labels.budget, "< 50 ms");
  assert.equal(m.labels.source, source);
  assert.match(m.labels.sourceSha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(written.labels.dispositions)["reconnect-30"], "unmeasured");
  assert.throws(() => run(root, ["--out", out]), /refusing to overwrite/);
});

test("measurements carry the machine state the suite stamped on their sources (KAI-117)", () => {
  const root = freshRoot();
  const busy = latency(1, ramp(100, 1.5));
  busy.labels = { ...busy.labels, quietState: "busy", quietFailed: "agent_processes" };
  seed(root, busy);
  seed(root, idle(1, [1, 1, 1, 1, 1]));
  const out = join(root, "out", "budget-suite.json");
  assert.equal(run(root, ["--out", out]), 0);
  const written = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(written.measurements.find((x) => x.name === "focused-input-1").labels.quietState, "busy");
  assert.equal(written.measurements.find((x) => x.name === "idle-cpu-1").labels.quietState, "unrecorded");
});
