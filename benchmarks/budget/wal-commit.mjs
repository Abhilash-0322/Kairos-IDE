#!/usr/bin/env node
// §5.2 Persistence row, PROXY (KAI-011 R1): the commit cost of the M5
// durability settings. It does NOT test the Persistence gate ("no acknowledged
// state loss; no broken foreign keys"); that is fault injection at outlines 1.2
// and 2.5. This only shows whether WAL + synchronous=FULL + fullfsync=ON is
// affordable for the P3 mutation/event/receipt transaction.
//
// Cells (randomized order, fresh database per run, warm-up discarded):
//   full-fullfsync    synchronous=FULL, fullfsync=ON   (the M5 setting on macOS)
//   full-nofullfsync  synchronous=FULL, fullfsync=OFF  (SQLite's macOS default)
//   normal            synchronous=NORMAL, fullfsync=OFF (comparator only)
//
// Usage: node benchmarks/budget/wal-commit.mjs [--runs 5] [--warmup 50] [--commits 500] [--out <file>] [--dir <tmp parent>]
// Writes one result.v1 file (default benchmarks/results/budget-wal-commit/...) and prints its path.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cv, parseArgs, percentile, REPO_ROOT, runPlan, startResult, writeResult } from "./lib/common.mjs";

// better-sqlite3 13.0.3 is pinned once, in @kairos/storage (master plan §0).
// Resolving it from there avoids a second dependency entry and lockfile change.
const requireFromStorage = createRequire(join(REPO_ROOT, "packages/storage/package.json"));
const Database = requireFromStorage("better-sqlite3");
const BETTER_SQLITE3_VERSION = requireFromStorage("better-sqlite3/package.json").version;

export const SUITE = "budget-wal-commit";

export const CELLS = {
  "full-fullfsync": { synchronous: "FULL", fullfsync: true },
  "full-nofullfsync": { synchronous: "FULL", fullfsync: false },
  normal: { synchronous: "NORMAL", fullfsync: false },
};

const SYNC_CODES = { 0: "OFF", 1: "NORMAL", 2: "FULL", 3: "EXTRA" };

// The minimum M5 tables one P3 transaction touches.
const SCHEMA = `
  CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL, order_key TEXT NOT NULL, revision INTEGER NOT NULL);
  CREATE TABLE events (seq INTEGER PRIMARY KEY, aggregate_id TEXT NOT NULL REFERENCES tasks(id), type TEXT NOT NULL,
    schema_version INTEGER NOT NULL, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL);
  CREATE TABLE command_receipts (command_id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, result_json TEXT NOT NULL,
    committed_at TEXT NOT NULL);
`;

/** Opens a database with the cell's settings and asserts the effective values (M5 startup assertion). */
export function openDatabase(path, cell) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma(`synchronous = ${cell.synchronous}`);
  db.pragma(`fullfsync = ${cell.fullfsync ? "ON" : "OFF"}`);
  db.pragma(`checkpoint_fullfsync = ${cell.fullfsync ? "ON" : "OFF"}`);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const effective = {
    journalMode: db.pragma("journal_mode", { simple: true }),
    synchronous: SYNC_CODES[db.pragma("synchronous", { simple: true })],
    fullfsync: db.pragma("fullfsync", { simple: true }) === 1,
    checkpointFullfsync: db.pragma("checkpoint_fullfsync", { simple: true }) === 1,
    foreignKeys: db.pragma("foreign_keys", { simple: true }) === 1,
  };
  const wanted = { journalMode: "wal", synchronous: cell.synchronous, fullfsync: cell.fullfsync, foreignKeys: true };
  for (const [key, value] of Object.entries(wanted)) {
    if (effective[key] !== value) {
      db.close();
      throw new Error(`effective ${key} is ${effective[key]}, wanted ${value}`);
    }
  }
  return { db, effective };
}

/** One run: fresh database, `warmup` discarded commits, then `commits` timed ones. Returns ms per commit. */
export function runCell(cell, { warmup, commits, dir: parent }) {
  const dir = mkdtempSync(join(parent, "kairos-wal-"));
  try {
    const { db, effective } = openDatabase(join(dir, "kairos.db"), cell);
    db.exec(SCHEMA);
    db.prepare("INSERT INTO tasks VALUES ('KAI-T1', 'in-progress', 'a0', 0)").run();
    const bump = db.prepare("UPDATE tasks SET revision = revision + 1, order_key = ? WHERE id = 'KAI-T1'");
    const event = db.prepare(
      "INSERT INTO events (aggregate_id, type, schema_version, occurred_at, payload_json) VALUES ('KAI-T1', 'task.updated', 1, ?, ?)",
    );
    const receipt = db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?)");
    const payload = JSON.stringify({ field: "status", from: "planning", to: "in-progress", note: "x".repeat(200) });
    const commit = db.transaction((i) => {
      const at = new Date().toISOString();
      bump.run(`a${i}`);
      event.run(at, payload);
      receipt.run(`cmd-${i}`, `sha256:${i.toString(16).padStart(64, "0")}`, '{"ok":true}', at);
    });
    const samples = [];
    for (let i = 0; i < warmup + commits; i += 1) {
      const start = process.hrtime.bigint();
      commit(i);
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      if (i >= warmup) {
        samples.push(Number(ms.toFixed(4)));
      }
    }
    const fk = db.pragma("foreign_key_check");
    const integrity = db.pragma("integrity_check", { simple: true });
    db.close();
    if (fk.length > 0 || integrity !== "ok") {
      throw new Error(`database check failed: integrity ${integrity}, ${fk.length} foreign key violations`);
    }
    return { samples, effective };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv, { runs: 5, warmup: 50, commits: 500, out: "", dir: tmpdir() });
  const result = startResult(SUITE);
  const plan = runPlan(Object.keys(CELLS), options.runs);
  const medians = Object.fromEntries(Object.keys(CELLS).map((name) => [name, []]));
  const started = Date.now();
  for (const { cell: name, run } of plan) {
    const { samples, effective } = runCell(CELLS[name], options);
    const median = percentile(samples, 50);
    medians[name].push(median);
    result.measurements.push({
      name: "commit-latency",
      unit: "ms",
      samples,
      labels: {
        cell: name,
        run: String(run),
        synchronous: effective.synchronous,
        fullfsync: String(effective.fullfsync),
        checkpointFullfsync: String(effective.checkpointFullfsync),
        journalMode: effective.journalMode,
      },
    });
    console.error(`${name} run ${run}: p50 ${median} ms, p95 ${percentile(samples, 95)} ms`);
  }
  const worst = Math.max(...Object.values(medians).map((values) => cv(values)));
  result.variance = { method: "cv", sampleCount: options.runs, value: Number(worst.toFixed(4)) };
  result.labels = {
    row: "Persistence",
    disposition: "proxy",
    proxyNote: "Commit cost of WAL + synchronous=FULL + fullfsync only; does not test the no-acknowledged-loss gate",
    gateOutline: "1.2, 2.5",
    transaction: "P3 shape: task update + event insert + receipt insert",
    sqliteVersion: new Database(":memory:").prepare("SELECT sqlite_version() AS v").get().v,
    betterSqlite3: BETTER_SQLITE3_VERSION,
    runOrder: plan.map(({ cell, run }) => `${cell}#${run}`).join(","),
    warmupCommits: String(options.warmup),
    timedCommits: String(options.commits),
    dbParent: options.dir,
    elapsedSeconds: String(Math.round((Date.now() - started) / 1000)),
  };
  const path = writeResult(result, options.out || undefined);
  console.log(path);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
