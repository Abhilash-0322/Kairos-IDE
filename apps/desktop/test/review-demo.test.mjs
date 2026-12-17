// KAI-091 lane 9: the demo daemon's file.diff (test-only, apps/desktop/test/live/demo) through
// the demo bridge, whose responses are checked against the KSP schema, so the screenshots show
// the wire shapes kairosd sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ControlConnection } from "../dist/renderer/bridge/control.js";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { TerminalViews } from "../dist/renderer/bridge/terminal.js";
import { listChanges, readDiff } from "../dist/renderer/review/index.js";
import { createDemoBridge } from "./live/demo/demo-bridge.mjs";
import { IDS } from "./live/demo/demo-fixtures.mjs";
import { kspBrowserRegistry } from "@kairos/ksp/browser/schemas";

function demo(t) {
  const warnings = [];
  const made = createDemoBridge({ ControlConnection, TerminalViews, allowlist: CALLABLE_TYPES, registry: kspBrowserRegistry(), warn: (m) => warnings.push(m), transitionMs: 0, streamMs: 0 });
  t.after(() => { made.dispose(); assert.deepEqual(warnings.filter((m) => m.includes("schema")), []); });
  return made.bridge;
}

test("the demo working agent's changes cover modified, added, renamed, deleted and binary, in path order", async (t) => {
  const bridge = demo(t);
  const list = await listChanges(bridge, IDS.agents.working);
  assert.equal(list.truncated, false);
  assert.deepEqual(list.files.map((f) => [f.path, f.status, f.old_path]), [
    ["apps/desktop/assets/icon.png", "modified", null],
    ["apps/desktop/src/renderer/queue/TaskCard.tsx", "modified", null],
    ["apps/desktop/src/renderer/queue/order-key.ts", "added", null],
    ["apps/desktop/test/review.test.mjs", "added", null],
    ["services/kairosd/src/ksp/policy.rs", "deleted", null],
    ["services/kairosd/src/main.ts", "renamed", "services/kairosd/src/daemon.ts"],
  ]);
  assert.ok(list.files.find((f) => f.path.endsWith("icon.png")).binary);
  const card = list.files.find((f) => f.path.endsWith("TaskCard.tsx"));
  assert.ok(card.additions >= 3 && card.deletions >= 1, JSON.stringify(card));
  // Other agents' worktrees match their base.
  assert.deepEqual((await listChanges(bridge, IDS.agents.idle)).files, []);
});

test("the demo diff returns base and work texts, a rename's base from old_path, and refuses traversal", async (t) => {
  const bridge = demo(t);
  const card = await readDiff(bridge, IDS.agents.working, "apps/desktop/src/renderer/queue/TaskCard.tsx");
  assert.match(card.base_text, /<p>\{task\.summary\}<\/p>/);
  assert.match(card.work_text, /STATUS_LABEL/);
  const renamed = await readDiff(bridge, IDS.agents.working, "services/kairosd/src/main.ts", "services/kairosd/src/daemon.ts");
  assert.match(renamed.base_text, /listen\(storage\)/);
  assert.match(renamed.work_text, /maxClients: 64/);
  const gone = await readDiff(bridge, IDS.agents.working, "services/kairosd/src/ksp/policy.rs");
  assert.equal(gone.work_text, null);
  assert.equal((await readDiff(bridge, IDS.agents.working, "apps/desktop/assets/icon.png")).binary, true);
  await assert.rejects(readDiff(bridge, IDS.agents.working, "../x"), (e) => e.code === "E_PATH_TRAVERSAL");
});
