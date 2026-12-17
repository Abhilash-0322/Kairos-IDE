// KAI-193 L3 (from R3's repro, m4): sync_files rows whose id predates the folded ids (e8497950).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { SyncFilesService } from "../dist/sync/files/service.js";
import { fileId } from "../dist/sync/files/paths.js";
import { openIdentityStore } from "./identity-helpers.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const oldId = (scope, owner, path) => createHash("sha256").update(`${scope}\0${owner ?? ""}\0${path}`).digest("hex").slice(0, 32);
const HOST = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120";
let tick = 1_797_030_000_000;
const engine = { hostId: () => HOST, now: () => `${++tick}-000001-${HOST}`, registerTable() {}, setConflictProvider() {}, onApplied: () => () => {}, onTaskKeyChanged: () => () => {} };

async function setup(t, { inStep }) {
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  t.after(() => store.close());
  const project = await store.run("project.create", { name: "Sync" });
  const pid = project.project_id;
  const rel = "Notes/Plan.md";
  const bytes = Buffer.from("# Plan\n");
  mkdirSync(join(store.dir, "projects", pid, "Notes"), { recursive: true });
  writeFileSync(join(store.dir, "projects", pid, rel), bytes);
  const id = oldId("project", pid, rel);
  assert.notEqual(id, fileId("project", pid, rel), "the path has upper case, so the id changed");
  const hlc = `1797020000000-000001-${HOST}`;
  await store.sql("INSERT INTO sync_files (id, scope, owner_id, project_id, path, sha256, size, hlc, origin_host_id, deleted, base_sha256) VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, 0, NULL)", id, pid, pid, rel, sha(bytes), bytes.length, hlc, HOST);
  if (inStep) await store.sql("INSERT INTO sync_files_local (id, synced_sha256, synced_hlc, synced_origin, synced_base_sha256, disk_size, disk_mtime_ms, fetch_state, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 0, NULL, 0)", id, sha(bytes), hlc, HOST, bytes.length);
  else await store.sql("INSERT INTO sync_files_local (id, synced_sha256, fetch_state, updated_at) VALUES (?, NULL, 'lazy', 0)", id);
  const service = new SyncFilesService({ support: store.dir, storage: store.storage, engine, links: { onPeer: () => () => {}, peers: () => [] }, enabled: () => true, keepAllEvidence: () => false, manual: true, hostLabel: () => "MacBook" });
  service.start();
  t.after(() => service.close());
  return { store, service, pid, rel, id, bytes, hlc };
}

test("an in-step legacy-id row is left as is, the file is kept, and a folded-id row is recorded", async (t) => {
  const s = await setup(t, { inStep: true });
  await s.service.scan();
  await s.service.idle();
  const [old] = await s.store.all("SELECT * FROM sync_files WHERE id = ?", s.id);
  assert.equal(old.deleted, 0, "legacy row not marked deleted");
  assert.equal(old.hlc, s.hlc, "legacy row untouched");
  assert.equal(readFileSync(join(s.store.dir, "projects", s.pid, s.rel), "utf8"), "# Plan\n", "file kept");
  const [neu] = await s.store.all("SELECT * FROM sync_files WHERE id = ?", fileId("project", s.pid, s.rel));
  assert.equal(neu?.sha256, sha(s.bytes), "the file is recorded under the folded id");
  const st = await s.service.status(null);
  assert.deepEqual(st.projects.filter((p) => p.project_id === s.pid), [], "nothing pending");
});

test("R3 m4: a legacy-id row that was still pending (lazy) is not counted as pending", async (t) => {
  const s = await setup(t, { inStep: false });
  await s.service.scan();
  await s.service.idle();
  const st = await s.service.status(null);
  const row = st.projects.find((p) => p.project_id === s.pid);
  assert.equal(row, undefined, `stale legacy row still counted: ${JSON.stringify(row)}`);
});
