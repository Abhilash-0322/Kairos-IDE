import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateResult } from "../../result-schema/validate.mjs";
import { CELLS, main, openDatabase } from "../../budget/wal-commit.mjs";

test("each cell's effective pragmas match what it asks for", () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-wal-test-"));
  try {
    for (const [name, cell] of Object.entries(CELLS)) {
      const { db, effective } = openDatabase(join(dir, `${name}.db`), cell);
      db.close();
      assert.equal(effective.journalMode, "wal");
      assert.equal(effective.synchronous, cell.synchronous);
      assert.equal(effective.fullfsync, cell.fullfsync);
      assert.equal(effective.foreignKeys, true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tiny run writes a schema-valid proxy result with raw samples per cell and run", () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-wal-test-"));
  try {
    const out = join(dir, "result.json");
    main(["--runs", "2", "--warmup", "1", "--commits", "3", "--out", out, "--dir", dir]);
    const result = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(validateResult(result), { valid: true, errors: [] });
    assert.equal(result.labels.disposition, "proxy");
    assert.equal(result.measurements.length, Object.keys(CELLS).length * 2);
    for (const m of result.measurements) {
      assert.equal(m.samples.length, 3);
    }
    assert.throws(() => main(["--runs", "1", "--warmup", "0", "--commits", "1", "--out", out, "--dir", dir]), /overwrite/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
