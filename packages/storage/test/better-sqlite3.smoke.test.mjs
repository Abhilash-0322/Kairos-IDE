// SC5: better-sqlite3 must run real SQL, not just load.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { assertExpectedRuntime } from "../../../scripts/expect-runtime.mjs";

test("the expected runtime is running this test", () => {
  assertExpectedRuntime();
});

test("better-sqlite3 reports the pinned SQLite version", () => {
  const db = new Database(":memory:");
  try {
    assert.equal(db.prepare("select sqlite_version() as version").get().version, "3.53.4");
  } finally {
    db.close();
  }
});

test("FTS5 indexes and matches a document", () => {
  const db = new Database(":memory:");
  try {
    db.exec("create virtual table docs using fts5(body)");
    db.prepare("insert into docs (body) values (?), (?)").run("alpha terminal", "beta storage");
    const rows = db.prepare("select body from docs where docs match ?").all("terminal");
    assert.deepEqual(rows, [{ body: "alpha terminal" }]);
  } finally {
    db.close();
  }
});
