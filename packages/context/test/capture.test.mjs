import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CAPTURE_QUEUE_LIMIT, createCaptureEngine } from "@kairos/context";

let root;

function context(dir) {
  return {
    root: dir,
    projects: [{ id: "orchid", active: true }],
    openTasks: [{ task_id: "ORC-001", project_id: "orchid" }],
    budgets: { user: 2000, project: 3000, task: 2000 },
    now: () => "2026-11-19T00:00:00.000Z",
  };
}

function item(id, text = `Fact ${id}.`) {
  return { item_id: id, source: "agent_event", origin: "agent", text, context: { task_id: "ORC-001", project_id: "orchid", agent_id: null } };
}

/** A placer whose classify places the item text into the item's task scope. */
function placeAll() {
  return {
    id: "place-all",
    version: "1",
    model_id: null,
    stages: {
      classify: async (capture) => ({
        ok: true,
        value: { decision: "place", scope: "task", target_id: capture.context.task_id, fact: capture.text, reason: "test" },
      }),
    },
  };
}

function makeEngine(options) {
  const receipts = [];
  const engine = createCaptureEngine({ ...options, onReceipt: (r) => receipts.push(r) });
  return { engine, receipts };
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "kairos-capture-test-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("the toggle defaults to on and a captured fact lands in the scope file", async () => {
  const dir = await mkdtemp(join(root, "on-"));
  const { engine, receipts } = makeEngine({ placer: placeAll(), context: context(dir) });
  engine.capture(item("i1", "Orchid builds with pnpm."));
  await engine.drain();
  assert.deepEqual(receipts.map((r) => [r.stage, r.outcome]), [["project", "placed"]]);
  assert.equal(await readFile(join(dir, "tasks", "ORC-001", "data.md"), "utf8"), "- Orchid builds with pnpm.\n");
});

test("off skips the next item with no restart, explicit placement still works, and on resumes", async () => {
  const dir = await mkdtemp(join(root, "toggle-"));
  let on = true;
  const { engine, receipts } = makeEngine({ placer: placeAll(), context: context(dir), isEnabled: () => on });
  engine.capture(item("a"));
  await engine.drain();
  on = false;
  engine.capture(item("b"));
  await engine.drain();
  const skipped = receipts.at(-1);
  assert.deepEqual([skipped.stage, skipped.outcome, skipped.code], ["gate", "skipped", "R_CAPTURE_OFF"]);
  const explicit = await engine.place({ command_id: "c1", scope: "task", target_id: "ORC-001", text: "Placed by hand." });
  assert.equal(explicit.outcome, "placed");
  on = true;
  engine.capture(item("d"));
  await engine.drain();
  assert.equal(receipts.at(-1).outcome, "placed");
  const content = await readFile(join(dir, "tasks", "ORC-001", "data.md"), "utf8");
  assert.ok(!content.includes("Fact b."), "the skipped item never reached the file");
  assert.ok(content.includes("- Fact a.\n") && content.includes("- Placed by hand.\n") && content.includes("- Fact d.\n"));
});

test("a throwing toggle read fails closed: the item is skipped, not captured", async () => {
  const dir = await mkdtemp(join(root, "throw-"));
  const { engine, receipts } = makeEngine({ placer: placeAll(), context: context(dir), isEnabled: () => { throw new Error("settings store down"); } });
  engine.capture(item("i1"));
  await engine.drain();
  assert.deepEqual(receipts.map((r) => [r.stage, r.outcome, r.code]), [["gate", "skipped", "R_CAPTURE_OFF"]]);
});

test("queue overflow drops the oldest item with a receipt and counts the drop", async () => {
  const dir = await mkdtemp(join(root, "overflow-"));
  const rejectAll = {
    id: "reject-all",
    version: "1",
    model_id: null,
    stages: { classify: async () => ({ ok: true, value: { decision: "reject", code: "R_NOT_DURABLE", reason: "test" } }) },
  };
  const { engine, receipts } = makeEngine({ placer: rejectAll, context: context(dir) });
  for (let i = 0; i < CAPTURE_QUEUE_LIMIT + 2; i++) engine.capture(item(`q${i}`));
  assert.equal(engine.drops, 2);
  await engine.drain();
  const dropped = receipts.filter((r) => r.code === "R_QUEUE_OVERFLOW");
  assert.deepEqual(dropped.map((r) => [r.stage, r.outcome, r.item_id]), [
    ["queue", "dropped", "q0"],
    ["queue", "dropped", "q1"],
  ]);
  assert.equal(receipts.length, CAPTURE_QUEUE_LIMIT + 2, "every item ends in exactly one receipt");
  assert.equal(receipts.filter((r) => r.outcome === "rejected").length, CAPTURE_QUEUE_LIMIT);
});

test("the fact contract holds through the capture path: over-long and secret facts are rejected", async () => {
  const dir = await mkdtemp(join(root, "contract-"));
  const { engine, receipts } = makeEngine({ placer: placeAll(), context: context(dir) });
  engine.capture(item("long", "x".repeat(201)));
  engine.capture(item("secret", `api_key=${"KAIROSCANARY".padEnd(12, "9")}`));
  engine.capture(item("multi", "One. Two. Three."));
  await engine.drain();
  assert.deepEqual(
    receipts.map((r) => [r.item_id, r.stage, r.outcome, r.code]),
    [
      ["long", "validate", "rejected", "R_TOO_LONG"],
      ["secret", "validate", "rejected", "R_SECRET"],
      ["multi", "validate", "rejected", "R_TOO_MANY_SENTENCES"],
    ],
  );
});
