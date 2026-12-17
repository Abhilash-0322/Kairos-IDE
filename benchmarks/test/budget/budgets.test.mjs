// budgets.json is a verbatim copy of master plan §5.2 [MP] (KAI-117, m11-reports
// section 7.2). A budget edited here without the master plan, or the master plan
// without this file, fails this test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadBudgets } from "../../budget/lib/evaluate-lib.mjs";
import { loadPlan } from "../../budget/suite.mjs";

const budgets = loadBudgets();
const masterPlan = readFileSync(new URL("../../../docs/technical-design-master-plan.md", import.meta.url), "utf8").split("\n");

/** The §5.2 table: heading plus [workload, gate, method] per row. */
function section52() {
  const at = masterPlan.findIndex((line) => line.startsWith("### 5.2 "));
  assert.notEqual(at, -1, "master plan has a ### 5.2 heading");
  let i = at + 1;
  while (!masterPlan[i].startsWith("|")) i += 1;
  assert.deepEqual(masterPlan[i].split("|").slice(1, -1).map((c) => c.trim()), ["Workload", "Gate", "Method"]);
  const rows = [];
  for (i += 2; masterPlan[i]?.startsWith("|"); i += 1) {
    rows.push(masterPlan[i].split("|").slice(1, -1).map((c) => c.trim()));
  }
  return { heading: masterPlan[at], rows };
}

test("budgets.json rows equal the master plan §5.2 table, verbatim and in order", () => {
  const { heading, rows } = section52();
  assert.equal(budgets.heading, heading);
  assert.equal(budgets.rows.length, rows.length);
  budgets.rows.forEach((row, i) => {
    assert.deepEqual([row.workload, row.gate, row.method], rows[i], `row ${i + 1} (${row.id}) drifted from §5.2`);
  });
});

// Units as the gate text writes them, scaled to the machine unit.
const SCALE = { "%": { percent: 1 }, ms: { ms: 1 }, s: { ms: 1000 }, GiB: { MiB: 1024 }, MiB: { MiB: 1 }, "": { "tokens-estimate": 1 } };

test("every numeric budget is quoted from its gate and carries the same number", () => {
  for (const row of budgets.rows) {
    for (const check of row.checks.filter((c) => c.kind === "budget")) {
      assert.ok(row.gate.includes(check.gateText), `${check.id}: "${check.gateText}" is not in the gate "${row.gate}"`);
      const [, number, unit] = /([\d.,]+)\s*(%|ms|s|GiB|MiB)?/.exec(check.gateText.replace(/^.*?(?=\d)/, ""));
      const factor = SCALE[unit ?? ""]?.[check.unit];
      assert.ok(factor, `${check.id}: no scale from "${unit ?? ""}" to ${check.unit}`);
      assert.equal(check.value, Number(number.replaceAll(",", "")) * factor, `${check.id}: value ${check.value} ${check.unit} does not match "${check.gateText}"`);
      assert.ok(check.gateText.includes(check.comparator === ">=" ? "≥" : "<"), `${check.id}: comparator ${check.comparator} does not match "${check.gateText}"`);
    }
  }
});

test("check ids are unique and every check names a source and statistic", () => {
  const ids = budgets.rows.flatMap((row) => row.checks.map((c) => c.id));
  assert.equal(new Set(ids).size, ids.length);
  for (const check of budgets.rows.flatMap((row) => row.checks)) {
    assert.ok(["budget", "correctness", "tracked"].includes(check.kind), check.id);
    assert.ok(check.source?.suite, `${check.id} has a source suite`);
    if (check.kind !== "correctness") {
      assert.ok(check.source.measurement && check.statistic, `${check.id} names a measurement and statistic`);
    }
  }
});

test("lenient band and regression rule are the m11-reports values", () => {
  assert.equal(budgets.referenceHardware, "Mac16,8");
  assert.equal(budgets.bandFactor, 2);
  assert.equal(budgets.regression.minRelative, 0.1);
  assert.equal(budgets.regression.cvMultiplier, 2);
  assert.equal(budgets.regression.unstableCv, 0.1);
});

test("every check's suite is produced by a plan entry, and every plan row exists", () => {
  const plan = loadPlan();
  const produced = new Set(plan.entries.map((e) => e.produces));
  const rowIds = new Set(budgets.rows.map((r) => r.id));
  for (const check of budgets.rows.flatMap((row) => row.checks)) {
    assert.ok(produced.has(check.source.suite), `${check.id}: no plan entry produces ${check.source.suite}`);
  }
  for (const entry of plan.entries) {
    for (const row of entry.rows) assert.ok(rowIds.has(row), `${entry.id}: unknown row ${row}`);
  }
  for (const row of budgets.rows) {
    assert.ok(plan.entries.some((e) => e.rows.includes(row.id)), `row ${row.id} has no plan entry`);
  }
});
