// KAI-193 L3: the file sync rows over the wire, under strict schemas, in an in-process kairosd with a
// temp support folder. Without a sync engine every row answers E_NOT_READY (ships dark); with a fake
// engine (the L1 seam) they answer from real storage.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";

const opts = { timeout: 90_000 };

async function boot(support, extra = {}) {
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false }, ...extra });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token, role: "desktop", capabilities: [] });
  return {
    c,
    stop: async () => {
      c.close();
      daemon.stop();
      await daemon.stopped;
    },
  };
}

const ok = (response) => {
  assert.equal(response.ok, true, JSON.stringify(response.error ?? response).slice(0, 600));
  return response.body;
};

test("with L1's built-in engine and sync off, sync.files.* answer with nothing pending and sync.blob.get finds nothing", opts, async (t) => {
  const support = tempSupport(t);
  const { c, stop } = await boot(support);
  try {
    const status = await c.request("sync.files.status", {});
    assert.equal(status.ok, true);
    assert.equal(status.body.enabled, false, "sync.enabled defaults off (L2's peer_settings)");
    assert.deepEqual(status.body.projects, [], "nothing recorded or pending while off");
    const conflicts = await c.request("sync.files.conflicts", {});
    assert.deepEqual(conflicts.body, { conflicts: [] });
    const fetched = await c.request("sync.files.fetch", { command_id: uuidv7(Date.now()), file_id: "a".repeat(32) });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.body.state, "unknown");
    const blob = await c.request("sync.blob.get", { sha256: "b".repeat(64) });
    assert.equal(blob.ok, false);
    assert.equal(blob.error.code, "E_NOT_FOUND");
  } finally {
    await stop();
  }
});

test("with an engine: status, conflicts, blob chunks and fetch over the wire", opts, async (t) => {
  const support = tempSupport(t);
  const schema = migrationsWithPending();
  t.after(() => schema.cleanup());
  mkdirSync(join(support, "user"), { recursive: true });
  const text = "- synced fact\n";
  writeFileSync(join(support, "user", "data.md"), text);
  let n = 0;
  const engine = { hostId: () => "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70e005", now: () => `${Date.now()}-${String(++n).padStart(6, "0")}-host`, onApplied: () => () => {}, onTaskKeyChanged: () => () => {} };
  // L2's PeerService stand-in: sync on, keep_all_evidence off, no peers connected.
  const fakePeer = { links: { onPeer: () => () => {}, peers: () => [] }, syncSettings: () => ({ enabled: true, keep_all_evidence: false }), onSettings: () => () => {} };
  let service = null;
  const { c, stop } = await boot(support, { migrationsDir: schema.dir, testSyncFiles: { engine, peer: fakePeer, manual: true, onService: (s) => (service = s) } });
  try {
    assert.ok(service !== null);
    const report = await service.scan();
    assert.ok(report.recorded >= 1, JSON.stringify(report));
    const status = ok(await c.request("sync.files.status", {}));
    assert.equal(status.enabled, true);
    assert.equal(status.keep_all_evidence, false);
    assert.equal(status.eager_max_bytes, 1_048_576);
    assert.deepEqual(status.projects, []);
    assert.deepEqual(ok(await c.request("sync.files.conflicts", { include_resolved: true })).conflicts, []);
    const sha = createHash("sha256").update(text).digest("hex");
    const chunk = ok(await c.request("sync.blob.get", { sha256: sha, offset: 0 }));
    assert.equal(Buffer.from(chunk.data_base64, "base64").toString(), text);
    assert.equal(chunk.eof, true);
    const missing = await c.request("sync.blob.get", { sha256: "c".repeat(64) });
    assert.equal(missing.error.code, "E_NOT_FOUND");
    const commandId = uuidv7(Date.now());
    const fetched = ok(await c.request("sync.files.fetch", { command_id: commandId, file_id: "d".repeat(32) }));
    assert.equal(fetched.state, "unknown");
    assert.equal(fetched.receipt.command_id, commandId);
    const replay = ok(await c.request("sync.files.fetch", { command_id: commandId, file_id: "d".repeat(32) }));
    assert.equal(replay.receipt.replayed, true);
  } finally {
    await stop();
  }
});
