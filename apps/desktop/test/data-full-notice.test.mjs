// KAI-240: a full data.md is shown on its project, task or user data with kairosd's own sentence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DataFullText, dataRoot, readFullNotice } from "../dist/renderer/viewers/DataFullNotice.js";
import { FakeBridge } from "./fake-bridge.mjs";

const TEXT = "This project's data file is full: 2,982 of 3,000 bytes used. Kairos refused 132 new entries since 2026-12-02.";
const facts = (full) => ({ path: "data.md", lines: [], sha256: "0".repeat(64), bytes: 2982, limit_bytes: 3000, ...(full ? { full } : {}) });

test("only a project's or a task's data.md carries the notice", () => {
  const project = { kind: "project", project_id: "p1" };
  const task = { kind: "task", task_id: "t1" };
  assert.equal(dataRoot(project, "data.md"), project);
  assert.equal(dataRoot(task, "data.md"), task);
  assert.equal(dataRoot(project, "plan.md"), null);
  assert.equal(dataRoot(task, "evidence/data.md"), null);
  assert.equal(dataRoot({ kind: "repository", project_id: "p1" }, "data.md"), null);
  assert.equal(dataRoot({ kind: "workspace", agent_id: "a1" }, "data.md"), null);
});

test("a project is read by its ID, a task by its key, and the sentence is kairosd's", async () => {
  const bridge = new FakeBridge();
  bridge.on("context.read", () => facts({ refused: 132, since: null, last_at: null, text: TEXT }));
  bridge.on("task.get", () => ({ task: { task_id: "t1", key: "KAI-7" } }));
  assert.equal(await readFullNotice(bridge, { kind: "project", project_id: "p1" }), TEXT);
  assert.equal(await readFullNotice(bridge, { kind: "task", task_id: "t1" }), TEXT);
  assert.deepEqual(bridge.callsOf("context.read").map((c) => c.body), [
    { scope: "project", target_id: "p1", kind: "facts" },
    { scope: "task", target_id: "KAI-7", kind: "facts" },
  ]);
  assert.match(renderToStaticMarkup(createElement(DataFullText, { text: TEXT })), /role="status">This project&#x27;s data file is full: 2,982 of 3,000 bytes used\./);
});

test("a file with room, or a kairosd that does not send the field, shows nothing", async () => {
  const bridge = new FakeBridge();
  bridge.on("context.read", () => facts(null));
  assert.equal(await readFullNotice(bridge, { kind: "project", project_id: "p1" }), null);
});
