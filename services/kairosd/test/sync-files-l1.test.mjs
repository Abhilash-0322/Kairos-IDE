// KAI-193 L3 (M21 section 7) on L1's real sync stack: each host is L1's TestHost (the real Writer
// with SyncCapture, the real SyncEngineImpl, in-memory PeerHandle pairs) with the file-sync store
// module registered and a SyncFilesService on top. No fake engine: sync_files rows travel as L1
// change-log entries, and folder moves follow L1's own key-collision rename.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { SyncFilesService } from "../dist/sync/files/service.js";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { TestHost, linkPair } from "./sync-helpers.mjs";

const filesModule = await import(SYNC_FILES_HANDLER_MODULE);

async function filesHost(label, clock) {
  const h = await TestHost.create({ label, clock });
  h.writer.register(filesModule);
  Object.assign(h.queries, filesModule.queries);
  h.peers = [];
  h.service = new SyncFilesService({
    support: h.root,
    storage: h.storage,
    engine: h.engine,
    links: { onPeer: () => () => {}, peers: () => h.peers },
    enabled: () => true,
    keepAllEvidence: () => false,
    hostLabel: () => label,
    manual: true,
  });
  h.service.start();
  await h.engine.registered();
  return h;
}

/** L2 stand-in for content: each host's sync.blob.get is answered by the other host's service. */
function blobLinks(a, b) {
  const handle = (target) => ({
    hostId: target.hostId,
    label: target.label,
    request: async (type, body) => {
      assert.equal(type, "sync.blob.get");
      return target.service.blobChunk(body.sha256, body.offset ?? 0, body.length);
    },
    onPush: () => () => {},
    closed: new Promise(() => {}),
  });
  a.peers.push(handle(b));
  b.peers.push(handle(a));
}

const write = (h, relative, text) => {
  mkdirSync(join(h.root, relative, ".."), { recursive: true });
  writeFileSync(join(h.root, relative), text);
};
const read = (h, relative) => readFileSync(join(h.root, relative), "utf8");
const manifest = (h) => h.db.prepare("SELECT id, path, sha256, hlc, deleted, base_sha256, origin_host_id FROM sync_files ORDER BY id").all();

async function exchange(a, b) {
  await a.engine.syncNow();
  await b.engine.syncNow();
  await a.service.idle();
  await b.service.idle();
}

test("real L1 engine: a task file reaches the other Mac, both-side appends merge, and an L1 key rename moves the folder without touching the manifest", async () => {
  const base = { ms: Date.parse("2026-12-11T12:00:00Z") };
  const a = await filesHost("MacBook", () => base.ms);
  const b = await filesHost("Mac Mini", () => base.ms);
  const keyEvents = [];
  b.engine.onTaskKeyChanged((id, from, to) => keyEvents.push([id, from, to]));
  try {
    const project = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    const first = a.createTask(project.project_id, "one");
    let ab = linkPair(a, b);
    await ab.connect();
    await b.engine.addProject(project.project_id);
    blobLinks(a, b);
    assert.equal(b.task(first.task_id).key, first.key);

    // One side writes: the manifest row travels through L1's change log, the content over sync.blob.get.
    write(a, `tasks/${first.key}/notes.md`, "- start\n");
    base.ms += 1_000;
    await a.service.scan();
    await exchange(a, b);
    assert.equal(read(b, `tasks/${first.key}/notes.md`), "- start\n");
    assert.deepEqual(manifest(b), manifest(a));

    // Both sides append: base plus each side's lines in HLC order, on both Macs.
    write(a, `tasks/${first.key}/notes.md`, "- start\n- from A\n");
    base.ms += 1_000;
    await a.service.scan();
    write(b, `tasks/${first.key}/notes.md`, "- start\n- from B\n");
    base.ms += 1_000;
    await b.service.scan();
    for (let i = 0; i < 3; i += 1) await exchange(a, b);
    assert.equal(read(a, `tasks/${first.key}/notes.md`), "- start\n- from A\n- from B\n");
    assert.equal(read(b, `tasks/${first.key}/notes.md`), "- start\n- from A\n- from B\n");
    assert.deepEqual(manifest(b), manifest(a));

    // Apart, both Macs make the next key. B's task is created later, so L1 renames it on B
    // (SyncCapture.renaming) when they meet, and onTaskKeyChanged moves B's folder.
    ab.cut();
    base.ms += 10_000;
    const fromA = a.createTask(project.project_id, "made on A");
    base.ms += 60_000;
    const fromB = b.createTask(project.project_id, "made on B");
    assert.equal(fromA.key, fromB.key);
    write(b, `tasks/${fromB.key}/plan.md`, "# B's plan\n");
    write(b, `tasks/${fromB.key}/evidence/one.md`, "one\n");
    base.ms += 1_000;
    await b.service.scan();
    const before = manifest(b);
    ab = linkPair(a, b);
    await ab.connect();
    await b.service.idle();
    const renamed = b.task(fromB.task_id).key;
    assert.notEqual(renamed, fromB.key, "L1 renamed B's task");
    assert.deepEqual(keyEvents.at(-1), [fromB.task_id, fromB.key, renamed]);
    assert.equal(read(b, `tasks/${renamed}/plan.md`), "# B's plan\n", "the folder moved with the key");
    assert.equal(read(b, `tasks/${renamed}/evidence/one.md`), "one\n", "subfolders move too");
    assert.equal(existsSync(join(b.root, "tasks", fromB.key, "plan.md")), false, "A's task keeps the old key's folder");
    const after = manifest(b).filter((r) => before.some((o) => o.id === r.id));
    assert.deepEqual(after, before, "the move changes no manifest row (files are keyed by task ID)");
    assert.equal((await b.service.scan()).recorded, 0, "the moved folder records nothing new");

    // After the rename the file reaches A under the new key.
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(a.task(fromB.task_id).key, renamed);
    assert.equal(read(a, `tasks/${renamed}/plan.md`), "# B's plan\n");
    assert.equal(read(a, `tasks/${renamed}/evidence/one.md`), "one\n");
    assert.deepEqual(manifest(a), manifest(b));
    // Work continues under the new key on both Macs.
    write(a, `tasks/${renamed}/plan.md`, "# B's plan\n- edited on A\n");
    base.ms += 1_000;
    await a.service.scan();
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(read(b, `tasks/${renamed}/plan.md`), "# B's plan\n- edited on A\n");
    ab.cut();
  } finally {
    for (const h of [a, b]) {
      await h.service.close();
      await h.close();
    }
  }
});
