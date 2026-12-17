// KAI-193 L3 (from R3's repro): the sync.files.conflicts answer must match its own schema (ISO timestamps).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { openIdentityStore } from "./identity-helpers.mjs";

test("sync.files.conflicts with one conflict validates against sync-files.schema.json", async () => {
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  try {
    const project = await store.run("project.create", { name: "Sync" });
    const host = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120";
    const hlc = `1797030000000-000001-${host}`;
    await store.storage.apply("sync_files.conflict", {
      id: randomUUID(), file_id: "a".repeat(32), project_id: project.project_id, scope: "project", owner_id: project.project_id,
      path: "plan.md", copy_path: "plan.conflict-Mac-Mini-2026-12-11.md", kept_sha256: "b".repeat(64), kept_hlc: hlc, kept_origin: host,
      copy_sha256: "c".repeat(64), copy_hlc: hlc, copy_origin: host, created_by: host, kept_label: "MacBook", copy_label: "Mac Mini",
    });
    // What register.ts answers: { conflicts: await service.conflicts(...) }, which is this query.
    const conflicts = await store.storage.query("sync_files.conflicts", { project_id: null, include_resolved: false, limit: 200 });
    assert.equal(conflicts.length, 1);
    const violation = ksp.kspRegistry().validateBody("sync.files.conflicts", "response", { conflicts });
    assert.equal(violation, null, `schema violation: ${JSON.stringify(violation)}; created_at=${JSON.stringify(conflicts[0].created_at)}`);
  } finally {
    await store.close();
  }
});
