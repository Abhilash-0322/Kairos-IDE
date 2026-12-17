// KAI-035 SC3: a rescan after an external edit, delete and add updates the index without rewriting
// the file. Also the three triggers (startup, reconnect, watcher gap). Temp directories only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ContextFiles, HINT_OVERFLOW, MemoryFileIndex } from "@kairos/context";

const INPUT = {
  projects: [{ projectId: "alpha" }],
  tasks: [
    { taskId: "KAI-1", projectId: "alpha" },
    { taskId: "KAI-2", projectId: "alpha" },
  ],
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

let base;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "kairos-files-rescan-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

let counter = 0;
async function setup() {
  const support = join(base, `s${counter++}`);
  await mkdir(support, { mode: 0o700 });
  const index = new MemoryFileIndex();
  const service = new ContextFiles({ support, index, input: INPUT, hintDelayMs: 10 });
  await service.ensure();
  return { support, index, service };
}
const row = async (index, path) => (await index.all()).find((r) => r.path === path);

test("SC3: edit, delete and add are indexed and no file is rewritten", async () => {
  const { support, index, service } = await setup();
  const edited = join(support, "tasks", "KAI-1", "plan.md");
  const deleted = join(support, "tasks", "KAI-1", "agent-log.md");
  const added = join(support, "tasks", "KAI-1", "evidence", "result.md");
  const untouched = join(support, "tasks", "KAI-2", "plan.md");
  await writeFile(edited, "# KAI-1\n\nhuman edit\n");
  await writeFile(added, "evidence\n");
  await rm(deleted);
  const frozen = new Date("2020-01-01T00:00:00Z");
  await utimes(edited, frozen, frozen);
  await utimes(added, frozen, frozen);
  await utimes(untouched, frozen, frozen);
  const before = {};
  for (const path of [edited, added, untouched]) {
    const info = await stat(path);
    before[path] = { ino: info.ino, mtimeMs: info.mtimeMs, mode: info.mode, size: info.size, hash: sha(await readFile(path)) };
  }
  const priorDeleted = await row(index, "tasks/KAI-1/agent-log.md");

  const report = await service.rescan("manual");

  assert.deepEqual(report.changed, ["tasks/KAI-1/plan.md"]);
  assert.deepEqual(report.added, ["tasks/KAI-1/evidence/result.md"]);
  assert.deepEqual(report.missing, ["tasks/KAI-1/agent-log.md"]);
  assert.equal((await row(index, "tasks/KAI-1/plan.md")).sha256, before[edited].hash);
  assert.equal((await row(index, "tasks/KAI-1/evidence/result.md")).sha256, before[added].hash);
  const gone = await row(index, "tasks/KAI-1/agent-log.md");
  assert.equal(gone.state, "missing");
  assert.equal(gone.sha256, priorDeleted.sha256, "a missing file keeps its hash and its row");
  for (const path of [edited, added, untouched]) {
    const info = await stat(path);
    assert.deepEqual({ ino: info.ino, mtimeMs: info.mtimeMs, mode: info.mode, size: info.size, hash: sha(await readFile(path)) }, before[path], `${path} not rewritten`);
  }
  await assert.rejects(stat(deleted), "the deleted file was not recreated");
});

test("a file that comes back is shown restored and present again", async () => {
  const { support, index, service } = await setup();
  const path = join(support, "tasks", "KAI-2", "data.md");
  await rm(path);
  await service.rescan("manual");
  assert.equal((await row(index, "tasks/KAI-2/data.md")).state, "missing");
  await writeFile(path, "- a fact\n");
  const report = await service.rescan("manual");
  assert.deepEqual(report.restored, ["tasks/KAI-2/data.md"]);
  assert.equal((await row(index, "tasks/KAI-2/data.md")).state, "present");
});

test("startup, reconnect and watcher-gap triggers each run a full rescan with their reason", async () => {
  const { support, service } = await setup();
  await appendFile(join(support, "tasks", "KAI-1", "data.md"), "- fact one\n");
  const startup = await service.startup();
  assert.equal(startup.reason, "startup");
  assert.deepEqual(startup.changed, ["tasks/KAI-1/data.md"]);
  await appendFile(join(support, "tasks", "KAI-1", "data.md"), "- fact two\n");
  const reconnect = await service.reconnect();
  assert.equal(reconnect.reason, "reconnect");
  assert.deepEqual(reconnect.changed, ["tasks/KAI-1/data.md"]);
  await appendFile(join(support, "tasks", "KAI-1", "data.md"), "- fact three\n");
  const gap = await service.reportGap();
  assert.equal(gap.reason, "watcher-gap");
  assert.deepEqual(gap.changed, ["tasks/KAI-1/data.md"]);
});

test("a database rebuilt from nothing is repopulated by one rescan, and drift still shows", async () => {
  const { support, index, service } = await setup();
  await writeFile(join(support, "tasks", "KAI-1", "context.json"), `${JSON.stringify({ edited: true })}\n`);
  index.clear();
  const report = await service.rescan("startup");
  assert.equal(report.added.length, 1 + 4 + 2 * 4);
  assert.deepEqual(
    report.flagged.map((f) => [f.path, f.flags.join("+")]),
    [["tasks/KAI-1/context.json", "drift"]],
    "with no stored hash, drift is judged against the pure renderer",
  );
});

test("hints are only hints: a debounced burst becomes one rescan", async () => {
  const { support, service } = await setup();
  await writeFile(join(support, "user", "data.md"), "- user fact\n");
  const before = service.reports.length;
  for (let n = 0; n < 50; n++) {
    service.hint(`user/data.md#${n}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(service.reports.length - before, 1);
  assert.equal(service.reports.at(-1).reason, "watcher-hint");
  assert.deepEqual(service.reports.at(-1).changed, ["user/data.md"]);
});

test("more hints than the overflow limit is treated as a watcher gap", async () => {
  const { support, service } = await setup();
  await writeFile(join(support, "user", "data.md"), "- user fact\n");
  const before = service.reports.length;
  for (let n = 0; n <= HINT_OVERFLOW; n++) {
    service.hint(`p${n}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(service.reports.length - before, 1);
  assert.equal(service.reports.at(-1).reason, "watcher-gap");
});

test("a real fs watcher feeds hints and the index follows the disk", async () => {
  const { support, index, service } = await setup();
  const stop = service.watch();
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(join(support, "tasks", "KAI-2", "plan.md"), "# KAI-2\n\nedited under a watcher\n");
    const deadline = Date.now() + 5000;
    const want = sha(await readFile(join(support, "tasks", "KAI-2", "plan.md")));
    while (Date.now() < deadline && (await row(index, "tasks/KAI-2/plan.md")).sha256 !== want) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal((await row(index, "tasks/KAI-2/plan.md")).sha256, want);
  } finally {
    stop();
  }
});

test("symlinks are skipped, never followed or indexed", async () => {
  const { support, index, service } = await setup();
  const outside = join(base, "outside-secret.md");
  await writeFile(outside, "outside\n");
  await symlink(outside, join(support, "tasks", "KAI-1", "evidence", "link.md"));
  const report = await service.rescan("manual");
  assert.deepEqual(report.skipped, ["tasks/KAI-1/evidence/link.md"]);
  assert.equal(await row(index, "tasks/KAI-1/evidence/link.md"), undefined);
});

test("concurrent rescans coalesce and every caller gets a report", async () => {
  const { support, service } = await setup();
  await writeFile(join(support, "user", "data.md"), "- x\n");
  const results = await Promise.all(Array.from({ length: 10 }, () => service.rescan("manual")));
  assert.equal(results.length, 10);
  assert.ok(results.every((r) => r.total > 0));
});

test("ensure never recreates a path the index has seen: a deleted authored file stays missing", async () => {
  const { support, index, service } = await setup();
  await rm(join(support, "tasks", "KAI-1", "plan.md"));
  await service.rescan("manual");
  const again = await service.ensure({ ...INPUT, tasks: [...INPUT.tasks, { taskId: "KAI-3", projectId: "alpha" }] });
  assert.ok(again.created.includes("tasks/KAI-3/plan.md"), "a new task gets its files");
  assert.ok(!again.created.includes("tasks/KAI-1/plan.md"), "the deleted file is not re-seeded");
  await assert.rejects(stat(join(support, "tasks", "KAI-1", "plan.md")));
  assert.equal((await row(index, "tasks/KAI-1/plan.md")).state, "missing");
  assert.equal((await row(index, "tasks/KAI-3/plan.md")).state, "present");
});

test("onRescan sees every rescan, and onError sees a failed background rescan", async () => {
  const { support, index } = await setup();
  const seen = [];
  const errors = [];
  const failing = {
    all: () => index.all(),
    upsert: async () => {
      throw new Error("index write failed");
    },
  };
  const service = new ContextFiles({ support, index, input: INPUT, onRescan: (r) => seen.push(r.reason), onError: (reason, e) => errors.push([reason, e.message]) });
  await service.rescan("reconnect");
  assert.deepEqual(seen, ["reconnect"]);
  const broken = new ContextFiles({ support, index: failing, input: INPUT, hintDelayMs: 5, onError: (reason, e) => errors.push([reason, e.message]) });
  await writeFile(join(support, "user", "data.md"), "- changed\n");
  broken.hint("user/data.md");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(errors, [["watcher-hint", "index write failed"]]);
});

test("the watcher ignores events outside user, projects and tasks, so a log under <support> cannot cause a rescan loop", async () => {
  const { support, index, service } = await setup();
  await mkdir(join(support, "logs"), { recursive: true });
  const stop = service.watch();
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = service.reports.length;
    for (let n = 0; n < 20; n++) {
      await appendFile(join(support, "logs", "kairosd.log"), `line ${n}\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(service.reports.length, before, "no rescan ran for writes outside the watched roots");
    await writeFile(join(support, "user", "data.md"), "- inside\n");
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Native notifications may repeat after the debounce window. Allow no-op
    // rescans, while the deterministic hint-burst test checks exact coalescing.
    const reports = service.reports.slice(before);
    assert.ok(reports.length >= 1, "a write inside a watched root does rescan");
    assert.ok(reports.every((r) => r.reason === "watcher-hint"));
    const changed = reports.filter((r) => r.changed.length > 0);
    assert.equal(changed.length, 1, "exactly one rescan records the authored change");
    assert.deepEqual(changed[0].changed, ["user/data.md"]);
    assert.ok(reports.every((r) => r.added.length === 0 && r.missing.length === 0 && r.restored.length === 0));
    const content = await readFile(join(support, "user", "data.md"), "utf8");
    assert.equal(content, "- inside\n", "reconciliation preserves the authored bytes");
    const indexed = await row(index, "user/data.md");
    assert.equal(indexed.state, "present");
    assert.equal(indexed.bytes, Buffer.byteLength(content));
    assert.equal(indexed.sha256, sha(content), "the index matches the final disk bytes");
  } finally {
    stop();
  }
});

test("a partial flag survives later rescans of the unchanged file, and an edit re-judges it", async () => {
  const { support, index, service } = await setup();
  const path = join(support, "tasks", "KAI-1", "plan.md");
  await writeFile(path, "# one\n\nA long line cut off in the middle of a sentence by a crash\n");
  await service.rescan("manual");
  await writeFile(path, "# one\n\nA long line cut");
  await service.rescan("manual");
  assert.deepEqual((await row(index, "tasks/KAI-1/plan.md")).flags, ["partial"]);
  await service.rescan("startup");
  await service.rescan("reconnect");
  assert.deepEqual((await row(index, "tasks/KAI-1/plan.md")).flags, ["partial"], "still flagged after rescans that changed nothing");
  await writeFile(path, "# one\n\nA whole line now.\n");
  await service.rescan("manual");
  assert.deepEqual((await row(index, "tasks/KAI-1/plan.md")).flags, [], "a new edit re-judges the file");
});
