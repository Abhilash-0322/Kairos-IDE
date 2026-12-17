// M6-C14 (KAI-035 SC2): the drill records every M6 section 8 scenario, and Kairos changes zero
// authored bytes. Temp directory only. Set KAIROS_DRILL_REPORT to a path to keep the Markdown report.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { renderDrillMarkdown, runReconciliationDrill } from "@kairos/context";

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "kairos-files-drill-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("M6-C14: every section 8 scenario is recorded and zero authored bytes change", async () => {
  const report = await runReconciliationDrill(root);
  if (process.env.KAIROS_DRILL_REPORT) {
    await writeFile(process.env.KAIROS_DRILL_REPORT, renderDrillMarkdown(report));
  }
  const cells = new Set(report.records.map((record) => `${record.scenario}/${record.class}`));
  for (const scenario of ["edit-while-down", "delete-while-running", "truncate-mid-write", "watcher-gap-1000", "hand-edit-generated"]) {
    for (const cls of ["authored", "generated"]) {
      assert.ok(cells.has(`${scenario}/${cls}`), `records ${scenario}/${cls}`);
    }
  }
  for (const record of report.records) {
    assert.ok(record.met, `${record.scenario}/${record.class}: ${record.observed}`);
  }
  assert.ok(report.authoredFilesCompared > 0, "the byte-compare ran");
  assert.equal(report.authoredBytesChangedByKairos, 0);
  assert.equal(report.decision, "disk-stays-authority", report.decisionReason);
});

test("mutation check: the byte-compare catches a Kairos change to an authored file", async () => {
  // Simulate a buggy rescan that appends a byte to user/data.md after Kairos's step. The drill must count it.
  const report = await runReconciliationDrill(root, {
    afterKairosStep: async (support) => {
      await appendFile(join(support, "user", "data.md"), "x");
    },
  });
  assert.ok(report.authoredBytesChangedByKairos > 0, "the compare reports the changed authored file");
});
