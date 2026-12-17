#!/usr/bin/env node
// M5-C10 and M5-C11 timing harness. Emits one result.v1 JSON (benchmarks/README.md) holding every
// raw sample. A busy-machine timing is never evidence (conformance/pty/TIMING.md): unless run
// with --quiet-window under benchmarks/preflight/mac_quiet_preflight.py, the result is labeled
// "not evidence: busy machine". Heavy at full volume: run only through `pnpm run heavy`.
//
//   node packages/storage/bench/timing.mjs [--quick] [--quiet-window] [--out <file.json>]
//
// Measurements (unit ms):
//   commit.worker.fullfsync_on   one-row command through the worker API, n = 1,000 (M5-C10)
//   commit.core.fullfsync_on     the same commit on the writer core, no MessagePort hop, n = 1,000
//   commit.core.fullfsync_off    as above with fullfsync and checkpoint_fullfsync off (M5-C10)
//   loop.delay                   main-thread timer lateness, n = 10,000, during >= 1,000 commits (M5-C11)
//   reader.query                 registered read on the reader worker, n = 1,000, under 50 commits/s (M5-C11)
//   queue_full.reject            time for a full writer queue to answer S_QUEUE_FULL, n = 100 (M5-C11)
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations, openStorage, Writer, writerPragmas } from "@kairos/storage";
import { collectSystemInfo } from "../../../benchmarks/result-schema/system-info.mjs";
import { validateResult } from "../../../benchmarks/result-schema/validate.mjs";
import * as fixtureHandlers from "../test/fixtures/handlers.mjs";

const HANDLERS = new URL("../test/fixtures/handlers.mjs", import.meta.url).href;
const argv = process.argv.slice(2);
const quick = argv.includes("--quick");
const quietWindow = argv.includes("--quiet-window");
const outAt = argv.indexOf("--out");
const out = outAt >= 0 ? argv[outAt + 1] : null;
const N = quick ? { commits: 50, loop: 500, loopCommits: 50, reads: 50, queueRounds: 1, queueExtra: 10 } : { commits: 1000, loop: 10_000, loopCommits: 1000, reads: 1000, queueRounds: 10, queueExtra: 10 };

const cleanups = [];
const meta = (type, body) => ({ command_id: randomUUID(), command_type: type, input_hash: createHash("sha256").update(JSON.stringify(body)).digest("hex"), client_role: "bench" });
const project = () => {
  const id = randomUUID();
  return { args: { id, name: "bench" }, meta: meta("project.create", { id }) };
};

function support() {
  const dir = mkdtempSync(join(tmpdir(), "kairos-storage-timing-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(dir, extra = {}) {
  return openStorage({ supportDir: dir, lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() }, appVersion: "bench", handlerModules: [HANDLERS], ...extra });
}

async function workerCommits() {
  const storage = await open(support());
  const samples = [];
  try {
    for (let i = 0; i < N.commits; i += 1) {
      const { args, meta: m } = project();
      const t0 = performance.now();
      await storage.command("project.create", args, m);
      samples.push(performance.now() - t0);
    }
  } finally {
    await storage.close();
  }
  return samples;
}

function coreCommits(fullfsync) {
  const dir = support();
  const db = new Database(join(dir, "core.db"));
  const samples = [];
  try {
    for (const pragma of writerPragmas()) db.pragma(pragma);
    if (!fullfsync) {
      db.pragma("fullfsync = OFF");
      db.pragma("checkpoint_fullfsync = OFF");
    }
    for (const m of loadMigrations()) db.exec(m.sql);
    const writer = new Writer(db);
    writer.register(fixtureHandlers);
    for (let i = 0; i < N.commits; i += 1) {
      const { args, meta: m } = project();
      const t0 = performance.now();
      writer.command("project.create", args, m);
      samples.push(performance.now() - t0);
    }
  } finally {
    db.close();
  }
  return samples;
}

async function loopDelay() {
  const storage = await open(support());
  const samples = [];
  let commits = 0;
  try {
    let stop = false;
    const committing = (async () => {
      while (!stop || commits < N.loopCommits) {
        const { args, meta: m } = project();
        await storage.command("project.create", args, m);
        commits += 1;
      }
    })();
    await new Promise((resolve) => {
      let last = performance.now();
      const tick = () => {
        const now = performance.now();
        samples.push(Math.max(0, now - last - 1));
        last = now;
        if (samples.length >= N.loop) {
          stop = true;
          resolve();
        } else {
          setTimeout(tick, 1);
        }
      };
      setTimeout(tick, 1);
    });
    await committing;
  } finally {
    await storage.close();
  }
  return { samples, commits };
}

async function readerQueries() {
  const storage = await open(support());
  const samples = [];
  try {
    const projectId = randomUUID();
    await storage.command("project.create", { id: projectId, name: "p" }, meta("project.create", { projectId }));
    const taskId = randomUUID();
    await storage.command("task.create", { id: taskId, project_id: projectId, key: "K-BENCH", title: "t" }, meta("task.create", { taskId }));
    const timer = setInterval(() => {
      const { args, meta: m } = project();
      void storage.command("project.create", args, m);
    }, 20); // 50 commits per second
    try {
      for (let i = 0; i < N.reads; i += 1) {
        const t0 = performance.now();
        await storage.query("task.get", { id: taskId });
        samples.push(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 4));
      }
    } finally {
      clearInterval(timer);
    }
  } finally {
    await storage.close();
  }
  return samples;
}

async function queueFull() {
  const storage = await open(support());
  const samples = [];
  try {
    for (let round = 0; round < N.queueRounds; round += 1) {
      const inFlight = [];
      while (storage.queueDepth < 1024) {
        const { args, meta: m } = project();
        inFlight.push(storage.command("project.create", args, m));
      }
      for (let i = 0; i < N.queueExtra; i += 1) {
        const { args, meta: m } = project();
        const t0 = performance.now();
        const code = await storage.command("project.create", args, m).then(() => "ok", (e) => e.code);
        if (code !== "S_QUEUE_FULL") throw new Error(`a full queue answered ${code}`);
        samples.push(performance.now() - t0);
      }
      await Promise.all(inFlight);
    }
  } finally {
    await storage.close();
  }
  return samples;
}

function cv(samples) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const sd = Math.sqrt(samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length);
  return mean === 0 ? 0 : sd / mean;
}

const label = quietWindow ? "quiet window: valid only with its preflight report" : "not evidence: busy machine";
try {
  const result = collectSystemInfo({ suite: "storage-timing", fixtures: DEFAULT_MIGRATIONS_DIR });
  const worker = await workerCommits();
  const coreOn = coreCommits(true);
  const coreOff = coreCommits(false);
  const loop = await loopDelay();
  const reads = await readerQueries();
  const full = await queueFull();
  const common = { evidence: label };
  result.measurements = [
    { name: "commit.worker.fullfsync_on", unit: "ms", samples: worker, labels: { ...common, criterion: "M5-C10", budget: "p95 <= 25 ms" } },
    { name: "commit.core.fullfsync_on", unit: "ms", samples: coreOn, labels: { ...common, criterion: "M5-C10" } },
    { name: "commit.core.fullfsync_off", unit: "ms", samples: coreOff, labels: { ...common, criterion: "M5-C10" } },
    { name: "loop.delay", unit: "ms", samples: loop.samples, labels: { ...common, criterion: "M5-C11", budget: "p99 <= 10 ms", commits: String(loop.commits) } },
    { name: "reader.query", unit: "ms", samples: reads, labels: { ...common, criterion: "M5-C11", budget: "p95 <= 5 ms", load: "50 commits/s" } },
    { name: "queue_full.reject", unit: "ms", samples: full, labels: { ...common, criterion: "M5-C11", budget: "<= 1 ms", queue: "1024" } },
  ];
  result.variance = { method: "cv", sampleCount: worker.length, value: cv(worker) };
  result.labels = { evidence: label, harness: "packages/storage/bench/timing.mjs", volume: quick ? "quick" : "full" };
  const { valid, errors } = validateResult(result);
  if (!valid) {
    console.error(`timing result failed result.v1 validation:\n  ${errors.join("\n  ")}`);
    process.exitCode = 1;
  }
  const text = `${JSON.stringify(result)}\n`;
  if (out) writeFileSync(out, text);
  process.stdout.write(text);
} finally {
  cleanups.forEach((fn) => fn());
}
