// KAI-110 lane 2: the background development steward in kairosd with a stub model reply (no CLI
// runs): links and step evidence applied, human links untouched, the concept step from recorded
// prompts only, usage under source `development`, and the signature and interval gating (120 s
// between passes, 30 min after a failure). Port of DevelopmentStewardTests' runPass cases.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendConceptPrompts } from "@kairos/domain/development";
import { createDevelopmentStore } from "../dist/development/index.js";
import { ModelCallError } from "../dist/core-agents/model-call.js";
import { createStewardCall, createStewardScheduler, STEWARD_SETTING } from "../dist/development/tools/steward.js";

const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101";
const T0 = Date.parse("2026-12-02T12:00:00.000Z");

function fixture(t) {
  const support = mkdtempSync(join(tmpdir(), "kairos-steward-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.enabled": true }));
  const dir = join(support, "projects", PROJECT);
  mkdirSync(join(dir, "modules"), { recursive: true });
  writeFileSync(join(dir, "prd.md"), "# Demo PRD\n\n**Status:** draft.\n");
  writeFileSync(join(dir, "modules", "m1-auth.md"), "# M1 Auth\nLogin flow.\n");
  writeFileSync(join(dir, "concept.md"), appendConceptPrompts(null,
    [{ sha256: "a".repeat(64), text: "A queue for my agents.", receivedAt: "2026-12-01T10:00:00.000Z", taskKey: "DEM-1", source: "claude" }], "Demo").markdown);
  return { support, dir };
}

const tickets = (extra = []) => [
  { id: "DEM-1", title: "Write PRD", summary: "", status: "in-progress", isOpen: true },
  { id: "DEM-2", title: "Fix the build", summary: "", status: "backlog", isOpen: true },
  { id: "DEM-9", title: "Human-linked work", summary: "", status: "in-progress", isOpen: true },
  ...extra,
];

/** A `claude -p --output-format json` envelope with the proposal as structured_output. */
const envelope = (proposal) => JSON.stringify({ type: "result", is_error: false, structured_output: proposal, result: "", usage: { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 300 } });

test("a steward pass applies links and step evidence, leaves human links alone, and records usage", async (t) => {
  const { support } = fixture(t);
  let now = T0;
  const store = createDevelopmentStore({ support, now: () => new Date(now).toISOString() });
  await store.mutate(PROJECT, (p) => {
    p.links["DEM-9"] = { phase: "planning", step: "concept", source: "human", updatedAt: "2026-12-01T00:00:00.000Z" };
  });
  const calls = [];
  const usage = [];
  let reply = envelope({
    links: [{ taskID: "DEM-1", step: "prd", module: null }, { taskID: "DEM-2", step: null, module: null }, { taskID: "DEM-9", step: "research", module: null }],
    steps: [{ step: "prd", status: "done", evidence: "prd.md exists" }, { step: "concept", status: "done", evidence: "model says so" }],
  });
  const call = createStewardCall({
    support, env: { PATH: "/usr/bin", CLAUDECODE: "1" }, newId: (() => { let i = 0; return () => `id-${++i}`; })(), now: () => now,
    resolve: () => "/opt/stub/claude",
    run: async (argv, stdin, options) => {
      calls.push({ argv, stdin, options });
      if (reply instanceof Error) throw reply;
      return reply;
    },
    recordUsage: (event) => usage.push(event),
  });
  let list = tickets();
  const scheduler = createStewardScheduler({ store, projectIds: async () => [PROJECT], projectName: async () => "Demo", tickets: async () => list,
    call, enabled: () => true, now: () => now });

  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  const p = await store.load(PROJECT);
  assert.deepEqual({ ...p.links["DEM-1"], updatedAt: "" }, { phase: "planning", step: "prd", source: "steward", updatedAt: "" });
  assert.equal(p.links["DEM-2"].step, null, "outside the process");
  assert.equal(p.links["DEM-9"].source, "human");
  assert.equal(p.links["DEM-9"].step, "concept", "a human link is never replaced");
  assert.equal(p.steps.prd.status, "done");
  assert.equal(p.steps.prd.note, "prd.md exists");
  assert.equal(p.steps.prd.source, "steward");
  assert.equal(p.steps.concept.status, "done", "concept.md holds a recorded prompt");
  assert.equal(p.steps.concept.note, "concept.md records 1 prompt.", "the model's concept evidence is never used");
  assert.equal(p.steward.model, "claude/haiku");
  assert.match(p.steward.signature, /^[0-9a-f]{24}$/);
  assert.equal(p.steward.ranAt, new Date(T0).toISOString());
  assert.equal(p.steward.error, undefined);
  assert.ok(p.steward.summary.startsWith("Linked 1 task; 1 outside the process; raised prd → done"), p.steward.summary);

  // The model call: placement model and effort, no tools, the schema, the steward prompt on stdin.
  const { argv, stdin, options } = calls[0];
  assert.deepEqual(argv.slice(0, 6), ["/opt/stub/claude", "-p", "--model", "haiku", "--effort", "low"]);
  assert.ok(argv.includes("--json-schema") && argv.includes("--no-session-persistence"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.ok(argv[argv.indexOf("--system-prompt") + 1].startsWith("You keep a project's development-process tracker current"));
  assert.ok(stdin.includes("Project: Demo. Current development phase: Planning."));
  assert.ok(stdin.includes("prd.md | 31 B | Demo PRD — **Status:** draft."));
  assert.ok(stdin.includes("modules/m1-auth.md"));
  assert.equal(options.timeoutMs, 90_000);
  assert.equal(options.env.CLAUDECODE, undefined, "no agent identity reaches the child");
  assert.deepEqual(usage.map((e) => [e.source, e.component, e.provider, e.model]),
    [["development", "steward_prompt", "claude", "haiku"], ["development", "provider_usage", "claude", "haiku"]]);
  assert.equal(usage[0].characters, stdin.trim().length + argv[argv.indexOf("--system-prompt") + 1].length);
  assert.deepEqual([usage[1].actual_input_tokens, usage[1].actual_output_tokens, usage[1].cached_input_tokens], [1200, 80, 300]);
  assert.equal(usage[0].run_id, usage[1].run_id);
});

test("signature and interval gating: no pass until something changed and 120 s passed; failures retry after 30 min", async (t) => {
  const { support, dir } = fixture(t);
  // One provider, so one pass is one model call; fallback has its own test below.
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.enabled": true, "models.provider_order": ["claude"] }));
  let now = T0;
  const store = createDevelopmentStore({ support, now: () => new Date(now).toISOString() });
  await store.mutate(PROJECT, () => {});
  let calls = 0;
  let fail = false;
  const call = createStewardCall({ support, env: {}, newId: () => "id", now: () => now, resolve: () => "/opt/stub/claude",
    run: async () => {
      calls += 1;
      if (fail) throw new ModelCallError("timed out after 90s");
      return envelope({ links: [], steps: [] });
    } });
  let list = tickets();
  let enabled = true;
  const scheduler = createStewardScheduler({ store, projectIds: async () => [PROJECT], projectName: async () => "Demo", tickets: async () => list,
    call, enabled: () => enabled, now: () => now });

  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  assert.equal(calls, 1);
  now += 300_000;
  assert.deepEqual(await scheduler.tick(), [], "same signature: no pass");
  list = tickets([{ id: "DEM-3", title: "New work", summary: "", status: "backlog", isOpen: true }]);
  now += 1_000;
  assert.deepEqual(await scheduler.tick(), [PROJECT], "a new task changes the signature");
  writeFileSync(join(dir, "design.md"), "# Design\n");
  now += 60_000;
  assert.deepEqual(await scheduler.tick(), [], "a new file, but under 120 s since the last pass");
  now += 61_000;
  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  assert.equal(calls, 3);
  list = tickets([{ id: "DEM-3", title: "New work", summary: "", status: "resolved", isOpen: false }]);
  now += 200_000;
  assert.deepEqual(await scheduler.tick(), [], "a status change alone never triggers a model pass");

  // A failure is recorded, not thrown, and keeps the old signature; it retries after 30 minutes.
  fail = true;
  list = tickets([{ id: "DEM-4", title: "Another", summary: "", status: "backlog", isOpen: true }]);
  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  const failed = await store.load(PROJECT);
  assert.equal(failed.steward.error, "development: model unavailable (timed out after 90s)");
  assert.equal(failed.steward.model, "claude/haiku", "the last model is kept");
  now += 20 * 60_000;
  assert.deepEqual(await scheduler.tick(), []);
  now += 11 * 60_000;
  fail = false;
  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  assert.equal((await store.load(PROJECT)).steward.error, undefined);
  assert.equal(calls, 5);

  // The Settings switch stops the background loop; placement off makes a pass record why.
  enabled = false;
  list = tickets([{ id: "DEM-5", title: "More", summary: "", status: "backlog", isOpen: true }]);
  now += 600_000;
  assert.deepEqual(await scheduler.tick(), []);
  enabled = true;
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.enabled": false, [STEWARD_SETTING]: true }));
  assert.deepEqual(await scheduler.tick(), [PROJECT]);
  assert.equal((await store.load(PROJECT)).steward.error, "development: the placement model is off or has no provider");
  assert.equal(calls, 5, "no model call with placement off");
});

test("KAI-152: when Claude cannot answer, the steward asks Codex, and usage and the pass name the model that answered", async (t) => {
  const { support } = fixture(t);
  const usage = [];
  const call = createStewardCall({ support, env: {}, newId: () => "id", now: () => T0, resolve: (provider) => `/opt/stub/${provider}`, recordUsage: (event) => usage.push(event),
    run: async (argv) => {
      if (argv[0].endsWith("claude")) throw new ModelCallError("claude exited 1");
      writeFileSync(argv.find((arg) => arg.endsWith("answer.json")), '{"links":[],"steps":[]}'); // Codex answers in a file
      return "";
    } });
  const reply = await call("The development state");
  assert.equal(reply.model, "codex/gpt-6-luna");
  assert.deepEqual(usage.filter((e) => e.component === "steward_prompt").map((e) => `${e.provider}/${e.model}`), ["claude/haiku", "codex/gpt-6-luna"]);
});

test("development.sync's pass refuses a project with no enabled process, and the concept rule holds without a model", async (t) => {
  const { support } = fixture(t);
  const store = createDevelopmentStore({ support });
  const call = async () => { throw new Error("never called"); };
  const scheduler = createStewardScheduler({ store, projectIds: async () => [PROJECT], projectName: async () => "Demo", tickets: async () => tickets(), call, enabled: () => true });
  await assert.rejects(scheduler.sync(PROJECT), { message: "Demo has no enabled development process." });
  await store.mutate(PROJECT, (p) => { p.enabled = false; });
  await assert.rejects(scheduler.sync(PROJECT), { message: "Demo has no enabled development process." });
  assert.deepEqual(await scheduler.tick(), []);
  assert.equal(scheduler.running(PROJECT), false);
});
