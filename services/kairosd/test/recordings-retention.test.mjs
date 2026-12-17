// KAI-159 D2: a resolved or cancelled task keeps at most the last 2 MiB of each session's
// recording. Trimming deletes whole old 1 MiB segments and never the newest one, which the
// host may still be appending to. The query runs against the real schema.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { RECORDING_KEEP_BYTES, trimRecording, trimRecordings } from "../dist/cleanup/recordings.js";
import { CLEANUP_HANDLER_MODULE, CleanupRuntime } from "../dist/cleanup/runtime.js";

const MiB = 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), "kairosd-recordings-"));
after(() => rmSync(root, { recursive: true, force: true }));

function recording(dir, id, sizes) {
  const session = join(dir, id);
  mkdirSync(session, { recursive: true });
  sizes.forEach((size, i) => writeFileSync(join(session, `${String(i + 1).padStart(8, "0")}.seg`), Buffer.alloc(size, 0x61)));
  writeFileSync(join(session, "generations.jsonl"), '{"event":"start","epoch":1}\n');
  return session;
}

test("keeps the newest segments within 2 MiB and the generations log", () => {
  const dir = join(root, "a");
  const session = recording(dir, "s1", [MiB, MiB, MiB, MiB, 300_000]);
  const result = trimRecording(dir, "s1");
  assert.deepEqual(result, { session_id: "s1", before: 4 * MiB + 300_000, after: MiB + 300_000, removed: 3, over: false });
  assert.deepEqual(readdirSync(session).sort(), ["00000004.seg", "00000005.seg", "generations.jsonl"]);
  assert.equal(trimRecording(dir, "s1").removed, 0, "idempotent");
});

test("exactly 2 MiB stays whole; the newest segment is never removed, even when over", () => {
  const dir = join(root, "b");
  recording(dir, "s2", [MiB, MiB]);
  assert.equal(trimRecording(dir, "s2").removed, 0);
  recording(dir, "s3", [MiB, 3 * MiB]);
  const over = trimRecording(dir, "s3");
  assert.deepEqual([over.removed, over.after, over.over], [1, 3 * MiB, true]);
  assert.ok(existsSync(join(dir, "s3", "00000002.seg")));
});

test("unsafe ids and missing recordings are skipped", () => {
  const dir = join(root, "c");
  mkdirSync(dir, { recursive: true });
  assert.equal(trimRecording(dir, "../etc"), null);
  assert.equal(trimRecording(dir, "absent"), null);
  assert.deepEqual(trimRecordings(join(root, "nowhere"), ["x"]), []);
  assert.equal(RECORDING_KEEP_BYTES, 2 * MiB);
});

test("the cleanup runtime trims a closed task's sessions and never throws", async () => {
  const dir = join(root, "d");
  recording(dir, "s4", [MiB, MiB, MiB]);
  const traces = [];
  const asked = [];
  const runtime = (storage, recordingsDir = dir) => new CleanupRuntime({ storage, git: {}, mutex: {}, installId: "i", newId: () => "n", trace: (e, f) => traces.push([e, f]), recordingsDir });
  const storage = { query: async (name, params) => (asked.push([name, params]), ["s4", "no-recording"]) };
  assert.equal(await runtime(storage).trimRecordings("task-1"), 1);
  assert.deepEqual(asked, [["recordings.closed_sessions", { task_id: "task-1" }]]);
  assert.equal(traces[0][0], "recording.trimmed");
  assert.equal(await runtime({ query: async () => { throw new Error("db closed"); } }).trimRecordings(), 0);
  assert.equal(traces.at(-1)[0], "recording.trim_failed");
  assert.equal(await runtime(storage, undefined).trimRecordings(), 0, "no folder configured: nothing to do");
});

test("recordings.closed_sessions runs against the real schema", async () => {
  const support = join(root, "support");
  mkdirSync(join(support, "run"), { recursive: true });
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, CLEANUP_HANDLER_MODULE],
  });
  try {
    assert.deepEqual(await storage.query("recordings.closed_sessions", {}), []);
    assert.deepEqual(await storage.query("recordings.closed_sessions", { task_id: "none" }), []);
  } finally {
    await storage.close();
  }
});
