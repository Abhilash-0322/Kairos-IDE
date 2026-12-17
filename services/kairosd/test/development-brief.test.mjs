// KAI-110 lane 1: a launched agent's context file carries Focus Queue's development-process line
// (DevelopmentProcessBriefTests: linkedTaskNamesItsStep, outsideTaskGetsNothing,
// disabledProcessSilent), through the real launch pipeline with a fake PTY host.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { ContextFiles, MemoryFileIndex, characters, estimateTokens } from "@kairos/context";
import { PHASE_BRIEFS, addModule, link, setEnabled } from "@kairos/domain/development";
import { createLaunchContextSource } from "../dist/launch/context.js";
import { appendBriefLines, withDevelopmentBrief } from "../dist/development/brief.js";
import { createDevelopmentStore } from "../dist/development/store.js";
import { createBody, fakeHost, makePipeline, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

let store;
const cleanups = [];
before(async () => {
  store = await openLaunchStore();
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

async function launchContext(source, seeded, taskId) {
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host, context: source });
  await pipeline.create(createBody({ ...seeded, task_id: taskId }));
  assert.equal(host.spawns.length, 1);
  const path = host.spawns[0].env.KAIROS_CONTEXT_FILE;
  return path === undefined ? null : readFileSync(path, "utf8");
}

test("a launched agent's context file names its step for a linked task, and has nothing for a task outside the process", async () => {
  const s = scratch("kairos-dev-brief-");
  cleanups.push(s.cleanup);
  const seeded = await seedRepo(store, makeRepo(s.dir));
  const outside = await store.run("task.create", { project_id: seeded.project_id, title: "Outside task" });
  const unlinked = await store.run("task.create", { project_id: seeded.project_id, title: "Unlinked task" });
  const keyOf = async (id) => (await store.all("SELECT key FROM tasks WHERE id = ?", id))[0].key;
  const [linkedKey, outsideKey, unlinkedKey] = [await keyOf(seeded.task_id), await keyOf(outside.task_id), await keyOf(unlinked.task_id)];

  const development = createDevelopmentStore({ support: store.dir });
  await development.mutate(seeded.project_id, (p) => {
    addModule(p, "Auth");
    link(p, linkedKey, "modules", "auth");
    link(p, outsideKey, null);
  });
  const files = new ContextFiles({ support: store.dir, index: new MemoryFileIndex() });
  await files.ensure({ projects: [{ projectId: seeded.project_id }], tasks: [{ taskId: linkedKey, projectId: seeded.project_id }, { taskId: outsideKey, projectId: seeded.project_id }, { taskId: unlinkedKey, projectId: seeded.project_id }] });
  const source = withDevelopmentBrief(createLaunchContextSource(files), (id) => development.load(id), store.dir);

  const linkedText = await launchContext(source, seeded, seeded.task_id);
  assert.equal(linkedText, `Development process (Planning, step Module design files (experimental, optional), module Auth): ${PHASE_BRIEFS.planning}\n`);
  assert.equal((linkedText.match(/Development process/g) ?? []).length, 1, "at most one process line");

  // A task linked outside the process gets no line; with no facts either, no context file at all.
  assert.equal(await launchContext(source, seeded, outside.task_id), null);

  // An unlinked task gets the phase line only.
  assert.equal(await launchContext(source, seeded, unlinked.task_id), `Development process (Planning): ${PHASE_BRIEFS.planning}\n`);

  // A later phase's step follows that phase's rule; a disabled process stays out of briefs.
  await development.mutate(seeded.project_id, (p) => link(p, linkedKey, "scaffolding"));
  assert.equal(await launchContext(source, seeded, seeded.task_id), `Development process (Phase 0, step Scaffolding & environment): ${PHASE_BRIEFS.phase0}\n`);
  await development.mutate(seeded.project_id, (p) => setEnabled(p, false));
  assert.equal(await launchContext(source, seeded, seeded.task_id), null);
  assert.ok(existsSync(store.dir));
});

test("brief lines follow selected facts and recount characters and estimated tokens", () => {
  const block = { text: "## Kairos context\n\n### Task KAI-1\n- A fact.\n", characters: 42, estimated_tokens: 11, metadata_kind: "selector", x_tokens: 11, cap_tokens: 799 };
  const out = appendBriefLines(block, ["Development process (Planning): x"]);
  assert.equal(out.text, "## Kairos context\n\n### Task KAI-1\n- A fact.\n\nDevelopment process (Planning): x\n");
  assert.equal(out.characters, characters(out.text));
  assert.equal(out.estimated_tokens, estimateTokens(characters(out.text)));
  assert.equal(out.metadata_kind, "selector");
  assert.equal(out.x_tokens, 11, "selector metadata is kept");
  assert.equal(appendBriefLines(block, []), block);
});
