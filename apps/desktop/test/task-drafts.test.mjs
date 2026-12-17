import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListModel } from "../dist/renderer/load.js";
import { NewAgentSheet, NewTaskSheet } from "../dist/renderer/queue/Sheets.js";
import { NewAgentButton } from "../dist/renderer/queue/NewAgentButton.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { HoverIntent, TASK_DRAFT_AUTOSAVE_MS, TASK_DRAFT_CHANGE_EVENT, TASK_DRAFT_MENU_CLOSE_MS, TASK_DRAFT_STORAGE_KEY, TaskDraftStore, taskDraftMenuPlacement } from "../dist/renderer/queue/task-drafts.js";
import { MemoryStorage } from "../dist/renderer/files/drafts.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";

test("task prompt drafts survive in storage, stay project-scoped, and update without duplicates", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  const first = drafts.put("p1", null, "  Build the draft picker\nwith autosave  ", 10);
  assert.ok(first !== null);
  assert.match(first.draft_id, /^[0-9a-f-]{36}$/);
  assert.equal(drafts.put("p2", null, "Another project's prompt", 20).prompt, "Another project's prompt");
  const second = drafts.put("p1", null, "A second prompt", 30);
  const updated = drafts.put("p1", first.draft_id, "Build the updated picker", 40);

  assert.equal(updated.draft_id, first.draft_id);
  assert.deepEqual(drafts.list("p1").map((draft) => draft.prompt), ["Build the updated picker", "A second prompt"]);
  assert.equal(drafts.list("p1").length, 2);
  assert.equal(drafts.list("p2").length, 1);
  assert.equal(JSON.parse(storage.getItem(TASK_DRAFT_STORAGE_KEY)).length, 3);

  drafts.remove("p2", second.draft_id);
  assert.equal(drafts.list("p1").length, 2, "another project cannot delete this project's draft");
  drafts.remove("p1", first.draft_id);
  assert.deepEqual(drafts.list("p1").map((draft) => draft.prompt), ["A second prompt"]);
  assert.equal(drafts.put("p1", null, "   "), null);
  assert.equal(TASK_DRAFT_AUTOSAVE_MS, 3_000);
});

test("agent prompt drafts scope to their task and never mix with the project's task drafts", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  drafts.put("p1", null, "A task prompt", 10);
  const agent = drafts.put("p1", null, "An agent prompt for task t1", 20, "t1");
  const otherTask = drafts.put("p1", null, "An agent prompt for task t2", 30, "t2");
  assert.ok(agent !== null && otherTask !== null);

  assert.deepEqual(drafts.list("p1").map((draft) => draft.prompt), ["A task prompt"], "New Task sees only task prompts");
  assert.deepEqual(drafts.list("p1", "t1").map((draft) => draft.prompt), ["An agent prompt for task t1"]);
  assert.deepEqual(drafts.list("p1", "t2").map((draft) => draft.prompt), ["An agent prompt for task t2"]);
  assert.deepEqual(drafts.list("p2", "t1"), [], "another project's task has no drafts");

  const updated = drafts.put("p1", agent.draft_id, "The updated agent prompt", 40, "t1");
  assert.equal(updated.task_id, "t1");
  assert.deepEqual(drafts.list("p1", "t1").map((draft) => draft.prompt), ["The updated agent prompt"]);
  assert.equal(drafts.list("p1").length, 1, "updating a task's draft adds nothing to the project's task drafts");

  drafts.remove("p1", agent.draft_id);
  assert.deepEqual(drafts.list("p1", "t1"), []);
  assert.equal(drafts.list("p1", "t2").length, 1, "removing one task's draft keeps another task's");

  storage.setItem(TASK_DRAFT_STORAGE_KEY, JSON.stringify([{ draft_id: "d1", project_id: "p1", task_id: 7, prompt: "bad task id", saved_at: 1 }]));
  assert.deepEqual(drafts.list("p1", "t1"), [], "a malformed task_id is ignored");
});

test("task prompt drafts ignore malformed data and storage failures", () => {
  const storage = new MemoryStorage();
  storage.setItem(TASK_DRAFT_STORAGE_KEY, JSON.stringify([null, { draft_id: "bad" }]));
  const drafts = new TaskDraftStore(storage);
  assert.deepEqual(drafts.list("p1"), []);
  assert.ok(drafts.put("p1", null, "Recovered") !== null);
  storage.setItem(TASK_DRAFT_STORAGE_KEY, "not json");
  assert.deepEqual(drafts.list("p1"), []);

  const denied = new TaskDraftStore({ length: 0, key: () => null, getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } });
  assert.equal(denied.put("p1", null, "Not persisted"), null);
  assert.deepEqual(denied.list("p1"), []);
  assert.doesNotThrow(() => denied.remove("p1", "d1"));
  assert.equal(new TaskDraftStore(null).put("p1", null, "No storage"), null);
});

test("writes notify entry points in the same window, including delete, without publishing prompt text", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const target = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });
  const seen = [];
  const drafts = new TaskDraftStore(new MemoryStorage());
  target.addEventListener(TASK_DRAFT_CHANGE_EVENT, (event) => seen.push([drafts.list("p1").length, event.detail]));
  try {
    const draft = drafts.put("p1", null, "Cancel must refresh the plus hover", 10);
    drafts.remove("p1", draft.draft_id);
    assert.deepEqual(seen, [[1, undefined], [0, undefined]]);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, "window", previous);
  }
});

test("the actual rail plus and New Agent entries own scoped draft pickers before opening a sheet", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  const taskDraft = drafts.put(PROJECT.project_id, null, "Recovered from the plus", 10);
  const agentDraft = drafts.put(PROJECT.project_id, null, "Recovered from New Agent", 20, "t1");
  drafts.put(PROJECT.project_id, null, "Do not show task two", 30, "t2");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const bridge = new FakeBridge();
    const model = new ListModel(bridge);
    Object.assign(model.current, { phase: "ready", projects: [PROJECT], selectedProjectId: PROJECT.project_id });
    const rail = renderToStaticMarkup(createElement(QueueRail, {
      bridge, model, selectedAgentId: null, intents: { openAgent() {}, openFiles() {}, openDocument() {}, setMode() {} },
    }));
    assert.match(rail, /fq-draft-entry[^]*aria-label="New task"/);
    assert.match(rail, /Recovered from the plus/);
    assert.doesNotMatch(rail, /Recovered from New Agent|Do not show task two|role="dialog"/);
    const agent = renderToStaticMarkup(createElement(NewAgentButton, { bridge, task: taskView(), onLaunched() {} }));
    assert.match(agent, /fq-draft-entry[^]*fq-split-main/);
    assert.match(agent, /Recovered from New Agent/);
    assert.doesNotMatch(agent, /Recovered from the plus|Do not show task two|role="dialog"/);

    const taskSheet = (initialDraft) => renderToStaticMarkup(createElement(NewTaskSheet, {
      bridge, model, projectId: PROJECT.project_id, projectName: PROJECT.name, canLaunch: false, initialDraft, onClose() {},
    }));
    assert.match(taskSheet(taskDraft), /<textarea[^>]*>Recovered from the plus<\/textarea>/);
    assert.doesNotMatch(taskSheet(agentDraft), /<textarea[^>]*>Recovered from New Agent/);
    const agentSheet = (initialDraft) => renderToStaticMarkup(createElement(NewAgentSheet, {
      bridge, task: taskView(), initialDraft, onClose() {}, onLaunched() {}, onPhase() {},
    }));
    assert.match(agentSheet(agentDraft), /<textarea[^>]*>Recovered from New Agent<\/textarea>/);
    assert.doesNotMatch(agentSheet(taskDraft), /<textarea[^>]*>Recovered from the plus/);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous);
  }
});

test("the Create Task action exposes prompt-only draft rows with restore and easy delete controls", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  drafts.put(PROJECT.project_id, null, "Implement draft prompts\nwithout naming them", 10);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const bridge = new FakeBridge();
    const html = renderToStaticMarkup(createElement(NewTaskSheet, {
      bridge, model: new ListModel(bridge), projectId: PROJECT.project_id, projectName: PROJECT.name, canLaunch: false, onClose() {},
    }));
    assert.match(html, /Create Task ⌘↩/);
    assert.match(html, /class="fq-drafts-trigger"/);
    assert.match(html, /aria-label="Saved prompt drafts"/);
    assert.match(html, /Implement draft prompts\nwithout naming them/);
    assert.match(html, /title="Restore this prompt"/);
    assert.match(html, /aria-label="Delete draft: Implement draft prompts without naming them"/);
    assert.doesNotMatch(html, /Draft 1/);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous);
  }
});

test("the New Agent sheet exposes the task's own prompt drafts, never the project's task drafts or another task's", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  drafts.put(PROJECT.project_id, null, "A New Task draft", 10);
  drafts.put(PROJECT.project_id, null, "Review the parser on this task", 20, "t1");
  drafts.put(PROJECT.project_id, null, "Another task's agent draft", 30, "t2");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const bridge = new FakeBridge();
    const html = renderToStaticMarkup(createElement(NewAgentSheet, {
      bridge, task: taskView(), onClose() {}, onLaunched() {}, onPhase() {},
    }));
    assert.match(html, /Launch ⌘↩/);
    assert.match(html, /class="fq-drafts-trigger"/);
    assert.match(html, /aria-label="Saved prompt drafts"/);
    assert.match(html, /Review the parser on this task/);
    assert.doesNotMatch(html, /A New Task draft/);
    assert.doesNotMatch(html, /Another task&#x27;s agent draft/);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous);
  }
});

test("a restored draft is the prompt, not a row in its own sheet's list, so saving it never shifts Cancel", () => {
  const storage = new MemoryStorage();
  const drafts = new TaskDraftStore(storage);
  const editing = drafts.put(PROJECT.project_id, null, "The draft being edited", 10);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const bridge = new FakeBridge();
    const model = new ListModel(bridge);
    const sheet = () => renderToStaticMarkup(createElement(NewTaskSheet, {
      bridge, model, projectId: PROJECT.project_id, projectName: PROJECT.name, canLaunch: false, initialDraft: editing, onClose() {},
    }));
    const alone = sheet();
    assert.match(alone, /<textarea[^>]*>The draft being edited<\/textarea>/);
    assert.doesNotMatch(alone, /fq-drafts-trigger/, "the only draft is the prompt itself: no Drafts button beside Cancel");
    drafts.put(PROJECT.project_id, null, "Another saved draft", 20);
    const withOther = sheet();
    assert.match(withOther, /class="fq-drafts-trigger"[^]*Drafts <span>1<\/span>/);
    assert.match(withOther, /fq-draft-restore[^]*Another saved draft/);
    assert.doesNotMatch(withOther, /fq-draft-restore[^"]*"[^>]*>[^]*?<span>The draft being edited<\/span>/);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous);
  }
});

test("the drafts stay open while the pointer moves from Create Task to them, and close only after it leaves both", () => {
  const timers = new Map();
  let next = 0;
  const fake = { set: (fn, ms) => { const id = ++next; timers.set(id, { fn, ms }); return id; }, clear: (id) => timers.delete(id) };
  const changes = [];
  const intent = new HoverIntent((open) => changes.push(open), TASK_DRAFT_MENU_CLOSE_MS, fake);
  const fire = () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } };

  intent.enter();
  assert.equal(intent.open, true, "hovering Create Task opens the drafts");
  intent.leave();
  assert.equal(intent.open, true, "leaving the button does not close them at once");
  assert.equal([...timers.values()][0].ms, TASK_DRAFT_MENU_CLOSE_MS);
  intent.enter();
  assert.equal(timers.size, 0, "reaching the drafts cancels the pending close");
  fire();
  assert.equal(intent.open, true, "still open while the pointer is over the drafts");
  intent.leave();
  fire();
  assert.equal(intent.open, false, "closes after the pointer has left both for the grace period");
  intent.enter();
  intent.close();
  assert.equal(intent.open, false, "choosing a draft or Escape closes at once");
  assert.deepEqual(changes, [true, false, true, false]);
  assert.ok(TASK_DRAFT_MENU_CLOSE_MS >= 250, "the grace period is long enough to cross from the button to a draft");
});

test("the drafts line up below Create Task unless the window has no room there", () => {
  assert.deepEqual(taskDraftMenuPlacement({ top: 300, bottom: 330 }, 900), { side: "below", maxHeight: 300 });
  assert.deepEqual(taskDraftMenuPlacement({ top: 600, bottom: 630 }, 830), { side: "below", maxHeight: 188 });
  assert.equal(taskDraftMenuPlacement({ top: 760, bottom: 790 }, 860).side, "above");
  const css = readFileSync(new URL("../src/renderer/queue/queue.css", import.meta.url), "utf8");
  assert.match(css, /\.fq-draft-popover \{\n  position: fixed;/, "fixed, so the scrolling sheet cannot clip it");
  assert.match(css, /\.fq-draft-popover\.open \.fq-draft-list li \{[^}]*calc\(var\(--i, 0\) \* 35ms\)/, "cards slide out one after another");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^@]*\.fq-draft-list li/);
});
